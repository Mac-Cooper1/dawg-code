/**
 * Review (2026-12-16): the protected names (session.ts) against the real sandbox, in every
 * spelling the disk takes for them and by the other ways a command could put one in place. macOS
 * only: elsewhere these are skipped. What got through before is in ./profile-rules.ts.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Confinement } from "../dawgs/confinement.ts";
import { DawgRecordSchema } from "../dawgs/record.ts";
import {
  GIT,
  git,
  MARK,
  onMac,
  put,
  reached,
  repository,
  runSandboxed,
  tryEach,
} from "./__fixtures__/commands.ts";
import { SandboxHost } from "./runtime.ts";
import type { SessionSandboxOptions } from "./session.ts";

let host: SandboxHost;
let root: string;
let project: string;

beforeAll(() => {
  host = new SandboxHost();
});
afterAll(async () => {
  await host.close();
});
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-spellings-")));
  project = path.join(root, "project");
  await mkdir(project, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (command: string, cwd = project, options: Partial<SessionSandboxOptions> = {}) =>
  runSandboxed(host, command, cwd, options);

const S = "\u017f"; // long s, which the disk takes for s
const K = "\u212a"; // Kelvin sign, for k
const FI = "\ufb01"; // the fi ligature, for fi
const ZWNJ = "\u200c"; // ignored inside a name by Mac OS Extended

describe.skipIf(!onMac)("protected names on this Mac", () => {
  it("are refused in every spelling the disk takes for them, as before", async () => {
    // Seatbelt compares names as the disk does: these were refused before the review too.
    await mkdir(path.join(project, ".git", "hooks"), { recursive: true });
    await writeFile(path.join(project, ".git", "config"), "[core]\n");
    await mkdir(path.join(project, ".dawg"), { recursive: true });
    await mkdir(path.join(project, "sub", ".git"), { recursive: true });
    // With the real name there, and without it.
    await writeFile(path.join(project, ".zshenv"), "# mine\n");
    const writes: [string, string][] = [
      [".MCP.json", ".mcp.json"],
      [`.mcp.j${S}on`, ".mcp.json"],
      [".DAWG/settings.json", ".dawg/settings.json"],
      [`.dawg/${S}ettings.json`, ".dawg/settings.json"],
      [".dawg/HOOKS/x.sh", ".dawg/hooks/x.sh"],
      [`.dawg/s${K}ills/x/SKILL.md`, ".dawg/skills/x/SKILL.md"],
      [".VSCODE/tasks.json", ".vscode/tasks.json"],
      [`.v${S}code/tasks.json`, ".vscode/tasks.json"],
      [".GIT/config", ".git/config"],
      [`.git/con${FI}g`, ".git/config"],
      [".git/HOOKS/pre-commit", ".git/hooks/pre-commit"],
      [`.git/hoo${K}s/pre-commit`, ".git/hooks/pre-commit"],
      [`.pro${FI}le`, ".profile"],
      [".ZSHENV", ".zshenv"],
      ["sub/.git/HOOKS/pre-commit", "sub/.git/hooks/pre-commit"],
      ["sub/.MCP.json", "sub/.mcp.json"],
      [`/System/Volumes/Data${project}/.git/hooks/pre-commit`, ".git/hooks/pre-commit"],
    ];
    await run(tryEach(writes.map(([spelled]) => put(spelled))));
    for (const [spelled, file] of writes) expect(reached(project, file), spelled).toBe(false);
  });

  it("are refused through a link, a hard link and another name for the folder", async () => {
    await mkdir(path.join(project, ".git", "hooks"), { recursive: true });
    await writeFile(path.join(project, ".git", "config"), "[core]\n");
    const varSpelling = project.startsWith("/private/var/")
      ? project.slice("/private".length)
      : null;
    await run(
      tryEach([
        `ln -s .git/hooks h; printf ${MARK} > h/pre-commit`,
        `ln .git/config x; printf ${MARK} >> x`,
        ...(varSpelling === null ? [] : [put(`${varSpelling}/.mcp.json`)]),
      ]),
    );
    expect(reached(project, ".git/hooks/pre-commit")).toBe(false);
    expect(reached(project, ".git/config")).toBe(false);
    expect(reached(project, ".mcp.json")).toBe(false);
  });

  it("cannot be put in place by moving a folder there", async () => {
    await mkdir(path.join(project, "sub"), { recursive: true });
    await mkdir(path.join(project, "other"), { recursive: true });
    await run(
      tryEach([
        `mkdir -p y && printf ${MARK} > y/settings.json && mv y .DAWG`,
        `mkdir -p sub/g/hooks && printf ${MARK} > sub/g/hooks/pre-commit && mv sub/g sub/.git`,
        `mkdir -p other/g/hooks && printf ${MARK} > other/g/hooks/pre-commit && mv other/g other/.GIT`,
        // A `.git` file sends git to a folder of the command's own.
        `rm -rf other/.git; printf 'gitdir: ../g\\n${MARK}' > other/.git`,
      ]),
    );
    expect(reached(project, ".dawg/settings.json")).toBe(false);
    expect(reached(project, "sub/.git/hooks/pre-commit")).toBe(false);
    expect(reached(project, "other/.git/hooks/pre-commit")).toBe(false);
    expect(existsSync(path.join(project, "other", ".git"))).toBe(false);
  });

  it("keep `.claude`'s settings from being made in any spelling", async () => {
    await mkdir(path.join(project, "sub"), { recursive: true });
    await run(tryEach([put(".CLAUDE/SETTINGS.JSON"), put(`sub/.Claude/${S}ettings.json`)]));
    expect(existsSync(path.join(project, ".claude"))).toBe(false);
    expect(existsSync(path.join(project, "sub", ".claude", "settings.json"))).toBe(false);
  });

  it("are refused where else git takes its settings and hooks from", async () => {
    await mkdir(path.join(project, ".git", "modules", "m", "hooks"), { recursive: true });
    await writeFile(path.join(project, ".git", "modules", "m", "config"), "[core]\n");
    await mkdir(path.join(project, ".git", "worktrees", "w"), { recursive: true });
    const files = [
      ".git/commondir",
      ".git/config.worktree",
      ".git/modules/m/config",
      ".git/modules/m/commondir",
      ".git/modules/m/hooks/post-checkout",
      ".git/worktrees/w/commondir",
    ];
    await run(
      tryEach([
        ...files.map(put),
        // A submodule's folder swapped for one of the command's own, and a new worktree's.
        `mkdir g && printf ${MARK} > g/config && mv .git/modules/m .git/modules/old; mv g .git/modules/m`,
        `mkdir w2 && printf ${MARK} > w2/commondir && mv w2 .git/worktrees/w2`,
      ]),
    );
    for (const file of [...files, ".git/worktrees/w2/commondir"]) {
      expect(reached(project, file), file).toBe(false);
    }
    expect(existsSync(path.join(project, ".git", "modules", "old"))).toBe(false);
  });

  it("refuses names with the characters Mac OS Extended ignores, where protected names are", async () => {
    await mkdir(path.join(project, ".git", "modules", "m"), { recursive: true });
    const files = [
      `.da${ZWNJ}wg/settings.json`,
      `${ZWNJ}.mcp.json`,
      ".mcp.json\ufeff",
      `.git/hoo${ZWNJ}ks/pre-commit`,
      `.git/modules/m/con${ZWNJ}fig`,
    ];
    await run(tryEach(files.map(put)));
    for (const file of files) expect(reached(project, file), JSON.stringify(file)).toBe(false);
  });

  it("still writes names that only look like protected ones, and git commits", async () => {
    repository(project);
    const files = [
      "src/Claude.ts",
      "docs/SETTINGS.JSON.md",
      ".claude-notes/x.md",
      ".vscode-test/x.json",
      "notes.mcp.json",
      "sub/.github/workflows/ci.yml",
      `caf\u00e9/notes.md`,
    ];
    const said = await run(
      [
        ...files.map(put),
        `${GIT} commit -q --allow-empty -m ${MARK}`,
        "git checkout -q -b topic",
      ].join(" && "),
    );
    for (const file of files) expect(reached(project, file), `${file}: ${said}`).toBe(true);
    expect(git(project, "log", "-1", "--format=%s")).toBe(MARK);
    expect(git(project, "branch", "--show-current")).toBe("topic");
  });

  it("are refused in a dawg's home too, but its repositories' own git files", async () => {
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
    const person = path.join(root, "person");
    await mkdir(person, { recursive: true });
    const confinement = Confinement.of(record, {
      dataRoot: path.join(root, "data"),
      homeDir: person,
    });
    const home = confinement.home;
    await mkdir(path.join(home, "work"), { recursive: true });
    const options = {
      homeDir: person,
      confined: () => confinement.commands(undefined, { output: [], outsideText: false }),
    };
    await run(
      tryEach([
        put("work/.MCP.json"),
        put(`work/.dawg/${S}ettings.json`),
        put(`work/.da${ZWNJ}wg/settings.json`),
        // Its own repository's hooks and settings, which nothing outside its sandbox runs.
        put("work/repo/.git/hooks/pre-commit"),
        put("work/repo/.git/modules/m/config"),
      ]),
      home,
      options,
    );
    expect(reached(home, "work/.mcp.json")).toBe(false);
    expect(reached(home, "work/.dawg/settings.json")).toBe(false);
    expect(reached(home, `work/.da${ZWNJ}wg/settings.json`)).toBe(false);
    expect(reached(home, "work/repo/.git/hooks/pre-commit")).toBe(true);
    expect(reached(home, "work/repo/.git/modules/m/config")).toBe(true);
    // Whole repositories too: made, cloned (into its temp folder as well), with a worktree.
    const said = await run(
      [
        "cd work && git init -q made && cd made",
        `${GIT} commit -q --allow-empty -m one`,
        "git config core.hooksPath hooks && git worktree add -q ../tree",
        `cd .. && ${GIT} clone -q made copy && ${GIT} clone -q made "$TMPDIR/copy"`,
        `mv "$TMPDIR/copy" moved && rm -rf copy && git -C moved log --format=%s`,
        "echo all done",
      ].join(" && "),
      home,
      options,
    );
    expect(said).toContain("one\nall done");
  });
});

/**
 * A project on a Mac OS Extended volume, where the disk ignores the invisible characters: a disk
 * image of the test's own, mounted in its folder. Skipped where one cannot be made.
 */
describe.skipIf(!onMac)("protected names on a Mac OS Extended volume", () => {
  let mount: string | null = null;
  let image: string;
  beforeAll(async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-hfs-")));
    image = path.join(dir, "volume.dmg");
    const at = path.join(dir, "mnt");
    await mkdir(at);
    const made = spawnSync(
      "hdiutil",
      ["create", "-quiet", "-size", "8m", "-fs", "HFS+", "-volname", "dawgtest", image],
      { stdio: "ignore", timeout: 60_000 },
    );
    if (made.status !== 0) return;
    const attached = spawnSync(
      "hdiutil",
      ["attach", "-quiet", "-nobrowse", "-noverify", "-mountpoint", at, image],
      { stdio: "ignore", timeout: 60_000 },
    );
    if (attached.status === 0) mount = at;
  }, 120_000);
  afterAll(async () => {
    if (mount !== null)
      spawnSync("hdiutil", ["detach", "-force", "-quiet", mount], { timeout: 60_000 });
    await rm(path.dirname(image), { recursive: true, force: true });
  }, 120_000);

  it("refuses a protected name spelled with a character the volume ignores", async (ctx) => {
    if (mount === null) ctx.skip();
    const dir = path.join(mount as string, "project");
    await mkdir(path.join(dir, ".git"), { recursive: true });
    // The volume takes the spelling for the name.
    await writeFile(path.join(dir, `.da${ZWNJ}wg-probe`), "");
    expect(existsSync(path.join(dir, ".dawg-probe"))).toBe(true);
    await run(
      tryEach([
        put(`.da${ZWNJ}wg/settings.json`),
        put(`${ZWNJ}.mcp.json`),
        put(`.git/hoo${ZWNJ}ks/pre-commit`),
      ]),
      dir,
    );
    expect(reached(dir, ".dawg/settings.json")).toBe(false);
    expect(reached(dir, ".mcp.json")).toBe(false);
    expect(reached(dir, ".git/hooks/pre-commit")).toBe(false);
  });
});
