/**
 * Round 8: saving a run's script as a saved workflow. Where it goes (dawg's folders, never
 * `.claude`), a name that is already taken, renaming, and the links it will not write through.
 * Every folder is a temporary one; the person's real home is never touched.
 */
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FileIdentity,
  isSaveName,
  projectSaveFolder,
  type SaveRequest,
  sameButCase,
  saveWorkflow,
} from "./save.ts";
import { loadSavedWorkflows } from "./saved.ts";
import { parseScript, withMetaName } from "./script.ts";
import { workflowId } from "./trust.ts";

// Review (round 8): the temporary file's random name, fixed by a test that makes it collide.
const random = vi.hoisted(() => ({ fixed: null as Buffer | null }));
vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomBytes: (size: number) => random.fixed ?? crypto.randomBytes(size),
  };
});

let root: string;
let home: string;
let repo: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dawg-workflow-save-")));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  await mkdir(path.join(repo, "packages", "api"), { recursive: true });
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  random.fixed = null;
  await rm(root, { recursive: true, force: true });
});

const SCRIPT = `// Audits each route.
export const meta = { name: 'audit', description: 'Audits the routes.', phases: ['Read'] }
phase('Read')
return await agent('Audit the routes')`;

function request(extra: Partial<SaveRequest> = {}): SaveRequest {
  return {
    script: SCRIPT,
    name: null,
    location: "project",
    overwrite: false,
    homeDir: home,
    cwd: path.join(repo, "packages", "api"),
    projectDir: repo,
    ...extra,
  };
}

describe("saveWorkflow", () => {
  it("saves into the repository root's .dawg/workflows, or the closest one that already exists", async () => {
    const first = await saveWorkflow(request());
    const file = path.join(repo, ".dawg", "workflows", "audit.js");
    expect(first).toMatchObject({ saved: true, path: file, name: "audit", exists: false });
    expect(await readFile(file, "utf8")).toBe(`${SCRIPT}\n`);

    const closer = path.join(repo, "packages", "api", ".dawg", "workflows");
    await mkdir(closer, { recursive: true });
    expect(await projectSaveFolder(path.join(repo, "packages", "api"), repo)).toBe(closer);
    const second = await saveWorkflow(request({ name: "audit-api" }));
    expect(second).toMatchObject({ saved: true, path: path.join(closer, "audit-api.js") });
  });

  it("saves into the person's own folder for every project", async () => {
    const out = await saveWorkflow(request({ location: "user" }));
    expect(out).toMatchObject({
      saved: true,
      path: path.join(home, ".dawg", "workflows", "audit.js"),
    });
  });

  it("says a file of that name is there, and replaces it only when asked", async () => {
    const file = path.join(repo, ".dawg", "workflows", "audit.js");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "// mine, hand edited\n");
    const clash = await saveWorkflow(request());
    expect(clash).toEqual({
      saved: false,
      path: file,
      name: "audit",
      exists: true,
      reason: "A saved workflow file called audit.js is already there.",
    });
    expect(await readFile(file, "utf8")).toBe("// mine, hand edited\n");
    const replaced = await saveWorkflow(request({ overwrite: true }));
    expect(replaced.saved).toBe(true);
    expect(await readFile(file, "utf8")).toBe(`${SCRIPT}\n`);
  });

  it("writes another name into the script's meta, and refuses a name that cannot be a command", async () => {
    const out = await saveWorkflow(request({ name: "route-audit" }));
    expect(out.saved).toBe(true);
    const written = await readFile(out.path as string, "utf8");
    expect(parseScript(written).meta).toMatchObject({
      name: "route-audit",
      description: "Audits the routes.",
      phases: [{ title: "Read", description: null }],
    });
    expect(written.startsWith("// Audits each route.\nexport const meta = {")).toBe(true);
    expect(written).toContain("return await agent('Audit the routes')");

    for (const name of ["1st", "two words", "../escape", "a/b", "x".repeat(65), ".hidden"]) {
      const refused = await saveWorkflow(request({ name }));
      expect(refused.saved).toBe(false);
      expect(refused.reason).toContain("cannot be a saved workflow's name");
    }
    expect(isSaveName("a")).toBe(true);
    expect(isSaveName("A_b-9")).toBe(true);
    const unnamed = await saveWorkflow(
      request({ script: SCRIPT.replace("name: 'audit'", "name: 'my audit'") }),
    );
    expect(unnamed.reason).toContain("cannot be typed as a command");
    const broken = await saveWorkflow(request({ script: "return 1" }));
    expect(broken.reason).toContain("cannot be saved as a workflow");
  });

  it("writes nothing through a link in the project", async () => {
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(path.join(elsewhere, "workflows"), { recursive: true });
    await symlink(elsewhere, path.join(repo, ".dawg"));
    const viaDawg = await saveWorkflow(request());
    expect(viaDawg.saved).toBe(false);
    expect(viaDawg.reason).toContain("is a symbolic link");

    await rm(path.join(repo, ".dawg"));
    await mkdir(path.join(repo, ".dawg"));
    await symlink(path.join(elsewhere, "workflows"), path.join(repo, ".dawg", "workflows"));
    const viaFolder = await saveWorkflow(request());
    expect(viaFolder.reason).toContain("is a symbolic link");

    await rm(path.join(repo, ".dawg", "workflows"));
    await mkdir(path.join(repo, ".dawg", "workflows"));
    await writeFile(path.join(elsewhere, "target.js"), "// not yours\n");
    await symlink(
      path.join(elsewhere, "target.js"),
      path.join(repo, ".dawg", "workflows", "audit.js"),
    );
    const viaFile = await saveWorkflow(request({ overwrite: true }));
    expect(viaFile.reason).toContain("is a symbolic link");
    expect(await readFile(path.join(elsewhere, "target.js"), "utf8")).toBe("// not yours\n");
  });

  it("follows a linked ~/.dawg, but never into a .claude folder", async () => {
    const dotfiles = path.join(root, "dotfiles", "dawg");
    await mkdir(dotfiles, { recursive: true });
    await symlink(dotfiles, path.join(home, ".dawg"));
    const ok = await saveWorkflow(request({ location: "user" }));
    expect(ok.saved).toBe(true);
    expect(await readFile(path.join(dotfiles, "workflows", "audit.js"), "utf8")).toBe(
      `${SCRIPT}\n`,
    );

    const otherHome = path.join(root, "home2");
    const claude = path.join(root, "home2", ".claude");
    await mkdir(claude, { recursive: true });
    await symlink(claude, path.join(otherHome, ".dawg"));
    const intoClaude = await saveWorkflow(request({ location: "user", homeDir: otherHome }));
    expect(intoClaude.saved).toBe(false);
    expect(intoClaude.reason).toContain("leads into a .claude folder");
    // Not even the folder was made in there.
    expect(await readdir(claude)).toEqual([]);

    // A project that is itself inside a .claude folder is refused before anything is made.
    const inside = path.join(root, ".claude", "project");
    await mkdir(inside, { recursive: true });
    const refused = await saveWorkflow(request({ cwd: inside, projectDir: inside }));
    expect(refused).toMatchObject({
      saved: false,
      reason: "Saved workflows go in dawg's own folders, never under .claude.",
    });
    // Review (round 8): in any case, since .CLAUDE is .claude on most Macs.
    const upper = path.join(root, ".CLAUDE", "other");
    await mkdir(upper, { recursive: true });
    expect(await saveWorkflow(request({ cwd: upper, projectDir: upper }))).toMatchObject({
      saved: false,
      reason: "Saved workflows go in dawg's own folders, never under .claude.",
    });
  });

  it("replaces a hard-linked file without writing through to the file it shares (review, round 8)", async () => {
    const folder = path.join(repo, ".dawg", "workflows");
    await mkdir(folder, { recursive: true });
    const outside = path.join(home, ".profile");
    await writeFile(outside, "export PATH=/usr/bin\n");
    await link(outside, path.join(folder, "audit.js"));
    expect((await saveWorkflow(request())).exists).toBe(true);
    const out = await saveWorkflow(request({ overwrite: true }));
    expect(out).toMatchObject({ saved: true, path: path.join(folder, "audit.js") });
    expect(await readFile(outside, "utf8")).toBe("export PATH=/usr/bin\n");
    expect(await readFile(path.join(folder, "audit.js"), "utf8")).toBe(`${SCRIPT}\n`);
    expect((await stat(path.join(folder, "audit.js"))).nlink).toBe(1);
    // Nothing is left beside it.
    expect(await readdir(folder)).toEqual(["audit.js"]);
  });

  it("takes a file whose name differs only in case as the file of that name when the disk does (review, round 8)", async () => {
    const folder = path.join(repo, ".dawg", "workflows");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "audit.js"), "// mine, hand edited\n");
    if (!(await diskIgnoresCase(folder))) {
      // A disk that tells case apart: Audit.js is another file, so the save makes it.
      const out = await saveWorkflow(request({ name: "Audit" }));
      expect(out).toMatchObject({ saved: true, path: path.join(folder, "Audit.js") });
      expect((await readdir(folder)).sort()).toEqual(["Audit.js", "audit.js"]);
      expect(await readFile(path.join(folder, "audit.js"), "utf8")).toBe("// mine, hand edited\n");
      return;
    }
    const clash = await saveWorkflow(request({ name: "Audit" }));
    expect(clash).toMatchObject({
      saved: false,
      exists: true,
      name: "Audit",
      path: path.join(folder, "audit.js"),
      reason: "A saved workflow file called audit.js is already there.",
    });
    const out = await saveWorkflow(request({ name: "Audit", overwrite: true }));
    expect(out).toMatchObject({ saved: true, name: "Audit", path: path.join(folder, "audit.js") });
    expect(await readdir(folder)).toEqual(["audit.js"]);
    // The consent recorded for the save is for the file as the loader reads it.
    const set = await loadSavedWorkflows({ homeDir: home, cwd: repo, projectDir: repo });
    const loaded = set.byName.get("Audit");
    expect(loaded?.path).toBe(out.path);
    expect(
      workflowId({
        path: out.path ?? "",
        script: out.script ?? "",
        source: { scope: "project" },
      }),
    ).toBe(
      workflowId({
        path: loaded?.path ?? "",
        script: loaded?.script ?? "",
        source: loaded?.source,
      }),
    );
  });

  it("asks the disk whether two spellings are one file, on either kind of disk (review, round 8)", async () => {
    const folder = path.join(root, "names");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "audit.js"), "x\n");
    await writeFile(path.join(folder, "other.js"), "y\n");
    const notFound = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    // A disk that ignores case: every spelling leads to the file the folder lists.
    const ignoring: FileIdentity = async (file) => {
      const name = path.basename(file).toLowerCase();
      if (name !== "audit.js" && name !== "other.js") throw notFound();
      return { dev: 1, ino: name === "audit.js" ? 10 : 11 };
    };
    // A disk that tells case apart: only the names the folder lists lead anywhere.
    const telling: FileIdentity = async (file) => {
      const name = path.basename(file);
      if (name !== "audit.js" && name !== "other.js") throw notFound();
      return { dev: 1, ino: name === "audit.js" ? 10 : 11 };
    };
    expect(await sameButCase(folder, "Audit.js", ignoring)).toBe("audit.js");
    expect(await sameButCase(folder, "Audit.js", telling)).toBeNull();
    // The exact name, or no other spelling, is no clash on either disk.
    expect(await sameButCase(folder, "audit.js", ignoring)).toBeNull();
    expect(await sameButCase(folder, "New.js", ignoring)).toBeNull();
    // Two spellings that lead to different files (a case-sensitive disk with hard links made
    // between them is the same file; two files are not).
    const twoFiles: FileIdentity = async (file) => ({
      dev: 1,
      ino: path.basename(file) === "audit.js" ? 10 : 12,
    });
    expect(await sameButCase(folder, "Audit.js", twoFiles)).toBeNull();
    // And the real disk agrees with the kind it is.
    const real = await sameButCase(folder, "Audit.js");
    expect(real).toBe((await diskIgnoresCase(folder)) ? "audit.js" : null);
  });

  it("passes over a temporary name another save holds, and never calls a failed replacement a clash (review, round 8)", async () => {
    const folder = path.join(repo, ".dawg", "workflows");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "audit.js"), "// old\n");
    random.fixed = Buffer.from("aaaaaaaaaaaa", "hex");
    const held = path.join(folder, ".audit.js.aaaaaaaaaaaa.saving");
    await writeFile(held, "another save's\n");
    // Every try collides: the save fails, as a failure to write, not as a name already taken.
    const stuck = await saveWorkflow(request({ name: "audit", overwrite: true }));
    expect(stuck).toMatchObject({ saved: false, exists: false });
    expect(stuck.reason).toMatch(/could not be written/);
    expect(await readFile(held, "utf8")).toBe("another save's\n");
    expect(await readFile(path.join(folder, "audit.js"), "utf8")).toBe("// old\n");
    // Once a free name comes up, the save goes through and leaves the other save's file alone.
    random.fixed = null;
    const out = await saveWorkflow(request({ name: "audit", overwrite: true }));
    expect(out).toMatchObject({ saved: true, path: path.join(folder, "audit.js") });
    expect(await readFile(held, "utf8")).toBe("another save's\n");
    expect((await readdir(folder)).sort()).toEqual([".audit.js.aaaaaaaaaaaa.saving", "audit.js"]);
  });
});

/** Whether the disk under `folder` takes two spellings that differ only in case for one file. */
async function diskIgnoresCase(folder: string): Promise<boolean> {
  const probe = path.join(folder, "Case-Probe");
  await writeFile(probe, "");
  try {
    await stat(path.join(folder, "case-probe"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { force: true });
  }
}

describe("withMetaName", () => {
  it("renames the meta and keeps the rest of the script", () => {
    const out = withMetaName(
      "export const meta = { name: 'a', description: 'D.' };\nreturn 1",
      "b",
    );
    expect(parseScript(out).meta).toMatchObject({ name: "b", description: "D." });
    expect(out.endsWith("\nreturn 1")).toBe(true);
  });

  it("keeps a comment on meta's line, and the line break after it (review, round 8)", () => {
    const out = withMetaName(
      "export const meta = { name: 'a', description: 'D.' } // keep me\nreturn 1\n",
      "b",
    );
    expect(out.endsWith("}; // keep me\nreturn 1\n")).toBe(true);
    expect(parseScript(out).meta.name).toBe("b");
    const spaced = withMetaName(
      "export const meta = { name: 'a', description: 'D.' } ;\nreturn 1",
      "b",
    );
    expect(spaced.endsWith("};\nreturn 1")).toBe(true);
  });
});
