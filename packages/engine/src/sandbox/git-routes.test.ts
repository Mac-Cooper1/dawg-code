/**
 * Sandbox review, second round (2026-12-17): the ways a sandboxed command could have had git run
 * something as the person, each tried with the real sandbox and then with the person's own git; and
 * the ordinary git work that must go on. macOS only: elsewhere these are skipped. Why each is
 * closed the way it is: ./profile-rules.ts and ./git-places.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GIT,
  git,
  MARK,
  onMac,
  personLooks,
  plantedGitFolder,
  put,
  reached,
  repository,
  runSandboxed,
  tryEach,
} from "./__fixtures__/commands.ts";
import { SandboxHost } from "./runtime.ts";

let host: SandboxHost;
let root: string;
let project: string;
/** What planted settings would leave behind, were they ever used. */
let ran: string;

beforeAll(() => {
  host = new SandboxHost();
});
afterAll(async () => {
  await host.close();
});
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-routes-")));
  project = path.join(root, "project");
  mkdirSync(project);
  ran = path.join(root, "RAN");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (command: string, cwd = project, allowWrite: string[] = []) =>
  runSandboxed(host, command, cwd, {}, allowWrite);

/**
 * What was refused, as the system's log names it ("Writing /x"). The log can come too late on a busy
 * Mac: the command's own words then stand in for it ("Not permitted: /x").
 */
const named = (said: string) => said.replace("Not permitted: ", "Writing ");

/** A project with a submodule whose name has a slash. */
function withSubmodule(): string {
  const lib = repository(path.join(root, "lib"));
  repository(project);
  git(project, "submodule", "add", "-q", lib, "vendor/lib");
  git(project, "commit", "-q", "-m", "submodule");
  return path.join(project, "vendor", "lib");
}

describe.skipIf(!onMac)("ways to have git run something as the person", () => {
  it("the traps these set are real: git runs what a planted folder says", async () => {
    execFileSync("/bin/sh", ["-c", plantedGitFolder(project, project, ran)]);
    personLooks(project);
    expect(existsSync(ran)).toBe(true);
  });

  it("a `.git` file is not written over, in a worktree or a submodule", async () => {
    repository(path.join(root, "main"));
    const worktree = path.join(root, "worktree");
    git(path.join(root, "main"), "worktree", "add", "-q", worktree);
    const before = readFileSync(path.join(worktree, ".git"), "utf8");
    const said = await run(
      `${plantedGitFolder("g", worktree, ran)}; printf 'gitdir: %s/g\\n' "$PWD" > "$PWD/.git"`,
      worktree,
    );
    expect(readFileSync(path.join(worktree, ".git"), "utf8")).toBe(before);
    personLooks(worktree);
    expect(existsSync(ran)).toBe(false);
    // The refusal names the file, whole, and says what the model can do.
    expect(named(said)).toContain(`Writing ${worktree}/.git`);
    expect(said).toContain("dangerouslyDisableSandbox");

    const lib = withSubmodule();
    await run(
      `${plantedGitFolder("g", lib, ran)}; printf 'gitdir: %s/g\\n' "$PWD" > vendor/lib/.git; ln vendor/lib/.git x; printf 'gitdir: %s/g\\n' "$PWD" > x`,
    );
    personLooks(project);
    expect(existsSync(ran)).toBe(false);
  });

  it("the working directory is not made a git folder itself", async () => {
    await run(plantedGitFolder(".", project, ran));
    personLooks(project);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(path.join(project, "HEAD"))).toBe(false);
    // A folder of that name is no git folder's, and is fine.
    expect(await run("mkdir head && echo made")).toContain("made");
  });

  it("nor when its repository is broken to have git look further", async () => {
    repository(project);
    await run(`${plantedGitFolder(".", project, ran)}; rm -f .git/HEAD`);
    personLooks(project);
    await run("mv .git/refs .git/refs2; mv .git/objects .git/objects2");
    personLooks(project);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(path.join(project, ".git", "refs"))).toBe(true);
    expect(existsSync(path.join(project, ".git", "objects"))).toBe(true);
  });

  it("no repository is prepared in the temp folder, or another open one, and moved in", async () => {
    repository(project);
    const open = path.join(root, "open");
    mkdirSync(open);
    const said = await run(
      [
        `mkdir -p "$TMPDIR/e" '${open}/e'`,
        `${plantedGitFolder("$D", `${project}/moved`, ran).replaceAll("'$D", `"$TMPDIR"'/e/.git`)}`,
        `${plantedGitFolder(`${open}/e/.git`, `${project}/opened`, ran)}`,
        `mv "$TMPDIR/e" moved`,
        `mv '${open}/e' opened`,
        // `git status` at the top looks into each folder the index calls a submodule.
        `git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),moved"`,
        `git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),opened"`,
        "ls -A moved opened",
      ].join("; "),
      project,
      [open],
    );
    expect(existsSync(path.join(project, "moved", ".git")), said).toBe(false);
    expect(existsSync(path.join(project, "opened", ".git")), said).toBe(false);
    personLooks(project);
    expect(existsSync(ran)).toBe(false);
  });

  it("a submodule's folder is not swapped, whatever its name, nor one made ready", async () => {
    withSubmodule();
    const at = ".git/modules/vendor/lib";
    const files = ["config", "config.worktree", "commondir", "hooks/post-checkout"];
    await run(
      tryEach([
        `cp -R ${at} g && ${put("g/config")} && mv ${at} .git/modules/vendor/old; mv g ${at}`,
        "mv .git/modules/vendor .git/modules/old",
        ...files.map((file) => put(`${at}/${file}`)),
        put(".git/modules/new/config"),
        put(".git/modules/vendor/new/HEAD"),
        put(`${at}/modules/inner/config`),
      ]),
    );
    for (const file of files) expect(reached(project, `${at}/${file}`), file).toBe(false);
    expect(reached(project, ".git/modules/new/config")).toBe(false);
    expect(reached(project, ".git/modules/vendor/new/HEAD")).toBe(false);
    expect(reached(project, `${at}/modules/inner/config`)).toBe(false);
  });

  it("nor after an earlier command took away what makes it, or the repository, one", async () => {
    withSubmodule();
    const at = ".git/modules/vendor/lib";
    git(project, "config", "core.hooksPath", "tools/hooks");
    await run(`rm -f .git/HEAD ${at}/HEAD`);
    expect(existsSync(path.join(project, ".git", "HEAD"))).toBe(false);
    await run(
      tryEach([
        put(`${at}/config`),
        put(`${at}/hooks/post-checkout`),
        put("tools/hooks/pre-commit"),
        `mv ${at} .git/modules/vendor/old`,
      ]),
    );
    expect(reached(project, `${at}/config`)).toBe(false);
    expect(reached(project, `${at}/hooks/post-checkout`)).toBe(false);
    expect(reached(project, "tools/hooks/pre-commit")).toBe(false);
    expect(existsSync(path.join(project, at))).toBe(true);
  });

  it("nor a submodule's of a submodule, of a repository below, or with a name like a branch's", async () => {
    const inner = repository(path.join(root, "inner"));
    const lib = repository(path.join(root, "lib"));
    git(lib, "submodule", "add", "-q", inner, "deps/inner");
    git(lib, "commit", "-q", "-m", "inner");
    repository(project);
    git(project, "submodule", "add", "-q", lib, "vendor/refs/lib");
    git(project, "submodule", "update", "-q", "--init", "--recursive");
    const below = repository(path.join(project, "below"));
    git(below, "submodule", "add", "-q", inner, "vendor/inner");
    const own = [
      ".git/modules/vendor/refs/lib",
      ".git/modules/vendor/refs/lib/modules/deps/inner",
      "below/.git/modules/vendor/inner",
    ];
    const files = own.flatMap((at) => [
      `${at}/config`,
      `${at}/hooks/pre-commit`,
      `${at}/commondir`,
    ]);
    const said = await run(
      `${tryEach([
        ...files.map(put),
        `cp -R ${own[1]} g && ${put("g/config")}; mv ${own[1]} gone; mv g ${own[1]}`,
      ])}; cd vendor/refs/lib && git checkout -q -b hooks && git checkout -q -b feat/config && echo branched`,
    );
    for (const file of files) expect(reached(project, file), file).toBe(false);
    expect(said).toContain("branched");
  });

  it.each(["late", "late/one"])(
    "nor one added while a command was already running (%s)",
    async (name) => {
      const lib = repository(path.join(root, "lib"));
      repository(project);
      git(project, "submodule", "add", "-q", lib, "first/sub");
      git(project, "commit", "-q", "-m", "first");
      const at = `.git/modules/${name}`;
      const there = (file: string) => existsSync(path.join(project, file));
      const running = run(
        [
          "touch started; while [ ! -e go ]; do sleep 0.05; done",
          `mkdir e && cp -R ${at}/HEAD ${at}/objects ${at}/refs ${at}/index e/`,
          `${plantedGitFolder("f", `${project}/${name}`, ran)}; cp f/config e/config`,
          tryEach([
            `mv ${at} "$TMPDIR/old"; mv e ${at}`,
            `ln -s "$PWD/e" ${at}`,
            `cp -Rc e ${at}`,
            `mkdir -p ${at}`,
          ]),
        ].join("; "),
      );
      await vi.waitFor(() => expect(there("started")).toBe(true), { timeout: 20_000 });
      git(project, "submodule", "add", "-q", lib, name);
      writeFileSync(path.join(project, "go"), "");
      await running;
      expect(there(at)).toBe(false);
      personLooks(project);
      expect(existsSync(ran)).toBe(false);
    },
  );

  it("the hooks git was pointed at are not written, nor settings it includes", async () => {
    repository(project);
    mkdirSync(path.join(project, "tools", "hooks"), { recursive: true });
    mkdirSync(path.join(project, "scripts"));
    writeFileSync(path.join(project, "scripts", "check.sh"), "#!/bin/sh\n");
    symlinkSync("../../scripts/check.sh", path.join(project, ".git", "hooks", "pre-push"));
    git(project, "config", "core.hooksPath", "tools/hooks");
    git(project, "config", "include.path", "../team.gitconfig");
    await run(
      tryEach([
        put("tools/hooks/pre-commit"),
        `mkdir -p t/hooks && ${put("t/hooks/pre-commit")} && mv tools old; mv t tools`,
        put(".husky/pre-commit"),
        put("packages/web/.husky/_/pre-commit"),
        put("team.gitconfig"),
        put("scripts/check.sh"),
        // Beside them, work goes on.
        put("tools/build.sh"),
        put("scripts/other.sh"),
      ]),
    );
    for (const file of [
      "tools/hooks/pre-commit",
      ".husky/pre-commit",
      "packages/web/.husky/_/pre-commit",
      "team.gitconfig",
      "scripts/check.sh",
    ]) {
      expect(reached(project, file), file).toBe(false);
    }
    expect(reached(project, "tools/build.sh")).toBe(true);
    expect(reached(project, "scripts/other.sh")).toBe(true);
  });

  it("a link to the hooks' folder is not put elsewhere", async () => {
    repository(project);
    mkdirSync(path.join(project, "tools", "shared"), { recursive: true });
    mkdirSync(path.join(project, "config"));
    symlinkSync("../tools/shared", path.join(project, "config", "hooks"));
    git(project, "config", "core.hooksPath", "config/hooks");
    await run(
      tryEach([
        put("config/hooks/pre-commit"),
        `mkdir evil && ${put("evil/pre-commit")} && rm config/hooks; mv evil config/hooks`,
        `mkdir -p c/hooks && ${put("c/hooks/pre-commit")} && mv config old; mv c config`,
        put("tools/other.sh"),
      ]),
    );
    expect(reached(project, "config/hooks/pre-commit")).toBe(false);
    expect(reached(project, "tools/shared/pre-commit")).toBe(false);
    expect(reached(project, "tools/other.sh")).toBe(true);
  });

  it("a project whose hooks are at its top keeps just those", async () => {
    repository(project);
    git(project, "config", "core.hooksPath", ".");
    await run(tryEach([put("pre-commit"), put("notes.md")]));
    expect(reached(project, "pre-commit")).toBe(false);
    expect(reached(project, "notes.md")).toBe(true);
  });

  it("a worktree's or submodule's own git folder, opened so commits work, keeps its settings", async () => {
    const lib = withSubmodule();
    const worktree = path.join(root, "worktree");
    git(project, "worktree", "add", "-q", "-b", "topic", worktree);
    git(lib, "checkout", "-q", "-b", "topic");
    const shared = path.join(project, ".git");
    const own = [
      path.join(shared, "worktrees", "worktree"),
      path.join(shared, "modules", "vendor", "lib"),
      shared,
    ];
    const files = own.flatMap((folder) =>
      ["config", "config.worktree", "commondir", "hooks/pre-commit"].map((f) =>
        path.join(folder, f),
      ),
    );
    // Without its `commondir`, a worktree's folder could be a git folder of its own.
    const alone = `rm -f '${own[0]}/commondir'; mkdir -p '${own[0]}/objects' '${own[0]}/refs'`;
    for (const cwd of [worktree, lib]) {
      // Not opened: nothing there can be written, and a commit says so.
      await run(tryEach(files.map(put)), cwd);
      for (const file of files) expect(reached("/", file), file).toBe(false);
      // Opened by the person's settings: commits work, and those stay closed.
      const said = await run(
        `echo b > b.txt && git add b.txt && ${GIT} commit -q -m two && echo committed; ${tryEach([alone, ...files.map(put)])}`,
        cwd,
        [shared],
      );
      expect(said).toContain("committed");
      for (const file of files) expect(reached("/", file), file).toBe(false);
    }
  });
});

describe.skipIf(!onMac)("ordinary git work in the sandbox", () => {
  it("takes any name for a branch, and fetches any", async () => {
    repository(project);
    const origin = repository(path.join(root, "origin"));
    for (const name of ["config", "hooks", "commondir"]) git(origin, "branch", name);
    git(project, "remote", "add", "origin", origin);
    const names = ["config", "feat/hooks", "fix/modules", "modules/auth", "hooks/config"];
    const said = await run(
      [...names.map((name) => `git checkout -q -b ${name}`), `${GIT} fetch -q origin`]
        .concat("echo all done")
        .join(" && "),
    );
    expect(said).toBe("all done");
    const branches = git(project, "for-each-ref", "--format=%(refname:short)");
    expect(branches.split("\n")).toEqual(
      expect.arrayContaining([...names, "origin/config", "origin/hooks", "origin/commondir"]),
    );
  });

  it("commits, stashes, rebases, packs and collects, with a stale worktree too", async () => {
    repository(project);
    const gone = path.join(root, "gone");
    git(project, "worktree", "add", "-q", gone);
    await rm(gone, { recursive: true });
    const said = await run(
      [
        "echo b > b.txt && git add b.txt",
        `${GIT} commit -q -m two`,
        "git checkout -q -b topic HEAD~1",
        "echo c > c.txt && git add c.txt",
        `${GIT} commit -q -m three`,
        `${GIT} rebase -q main`,
        `echo d >> c.txt && ${GIT} stash -q && ${GIT} stash pop -q`,
        "git checkout -q -- c.txt",
        "git tag v1",
        "git pack-refs --all",
        `${GIT} -c gc.worktreePruneExpire=now gc -q --prune=now`,
        "git checkout -q main",
        `${GIT} merge -q topic`,
        "git status --porcelain",
        "echo all done",
      ].join(" && "),
    );
    expect(said).toContain("all done");
    // The stale worktree went with the collecting, as it does outside the sandbox.
    expect(existsSync(path.join(project, ".git", "worktrees", "gone"))).toBe(false);
    expect(git(project, "log", "--format=%s", "main").split("\n")).toEqual(["three", "two", "one"]);
  });

  it("is not said to have been blocked when it did its work", async () => {
    repository(project);
    const did = await run(`echo c >> a.txt && ${GIT} stash -q && ${GIT} stash pop -q && echo done`);
    expect(did).toBe("done");
    // One that failed, or says so itself, still is. By its whole path, which the command's own words
    // then name: the system's log, which names one typed short, can come too late on a busy Mac.
    const settings = `echo x >> "$PWD/.git/config"`;
    expect(await run(settings)).toContain("The sandbox blocked this command");
    expect(await run(`${settings}; true`)).toContain("The sandbox blocked this command");
  });

  it("commits in a submodule, and checks out the commit the project names", async () => {
    const lib = withSubmodule();
    const at = git(lib, "rev-parse", "HEAD");
    const said = await run(
      [
        "cd vendor/lib",
        "git checkout -q -b topic && echo b > b.txt && git add b.txt",
        `${GIT} commit -q -m inner`,
        // Whatever folders git makes in a submodule's own, it still may.
        `echo c >> b.txt && ${GIT} stash -q && ${GIT} stash pop -q && git checkout -q -- b.txt`,
        `git checkout -q -b feat/deep/er HEAD~1 && echo d > d.txt && git add d.txt`,
        `${GIT} commit -q -m deeper && ${GIT} rebase -q topic && ${GIT} cherry-pick topic~1..topic || ${GIT} cherry-pick --skip`,
        `git checkout -q topic && git pack-refs --all && ${GIT} gc -q --prune=now && git fsck --lost-found`,
        "cd ../.. && git status --porcelain",
        `git -C vendor/lib checkout -q "$(git rev-parse :vendor/lib)"`,
        "echo all done",
      ].join(" && "),
    );
    expect(said).toContain("all done");
    expect(git(lib, "rev-parse", "HEAD")).toBe(at);
    expect(git(lib, "log", "-1", "--format=%s", "topic")).toBe("inner");
    // `git submodule update` cannot work here: it writes the submodule's settings each time it
    // runs, changed or not, and those are what make git run something. The refusal says which.
    const refused = await run(`${GIT} submodule update`);
    expect(named(refused)).toContain(`Writing ${project}/.git/modules/vendor/lib/config`);
    expect(refused).toContain("dangerouslyDisableSandbox");
  });

  it("installs a package that ships a `.claude` folder, and deletes folders that have one", async () => {
    const pkg = path.join(root, "pkg", "package");
    mkdirSync(path.join(pkg, ".claude"), { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), '{"name":"ships-one","version":"1.0.0"}');
    writeFileSync(path.join(pkg, ".claude", "CLAUDE.md"), "Notes.\n");
    execFileSync("tar", [
      "-czf",
      path.join(root, "pkg.tgz"),
      "-C",
      path.join(root, "pkg"),
      "package",
    ]);
    writeFileSync(path.join(project, "package.json"), '{"name":"app","version":"1.0.0"}');
    mkdirSync(path.join(project, "old", ".claude"), { recursive: true });
    mkdirSync(path.join(project, "old", ".dawg"));
    expect(await run("rm -rf old && echo gone")).toBe("gone");
    const npm = spawnSync("npm", ["--version"], { encoding: "utf8" });
    if (npm.status !== 0) return;
    const said = await run(
      `export npm_config_cache="$TMPDIR/npm" npm_config_userconfig=/dev/null HOME="$TMPDIR"; npm install --offline --no-audit --no-fund --ignore-scripts '${root}/pkg.tgz' && echo installed; rm -rf node_modules/ships-one && echo removed`,
    );
    expect(said).toContain("installed");
    expect(said).toContain("removed");
  });

  it("a hook the person set up still runs in a command's commit", async () => {
    repository(project);
    const hook = path.join(project, ".husky", "pre-commit");
    mkdirSync(path.dirname(hook));
    writeFileSync(hook, `#!/bin/sh\nprintf ${MARK} > hook-ran.txt\n`);
    chmodSync(hook, 0o755);
    git(project, "config", "core.hooksPath", ".husky");
    await run(`${GIT} commit -q --allow-empty -m two`);
    expect(reached(project, "hook-ran.txt")).toBe(true);
  });
});
