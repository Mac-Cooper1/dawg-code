/**
 * Phase 6, milestone 17, against the real sandbox and git: a copy of the person's repository is
 * made in a dawg's sandbox, the dawg commits on a branch there, and the branch reaches the person's
 * repository only when they bring it in. Before that, nothing in their repository changes, its
 * `.git` above all; and bringing it in runs nothing of the copy's, writes over no branch, and
 * touches neither the current branch nor the files. The copy's own hooks and MCP servers never run.
 *
 * Where the sandbox cannot run these are skipped: workspace.test.ts shows that no copy is made or
 * read there, and nothing of the person's repository is touched.
 */
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionRuntime } from "../runtime/session.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { SessionSandbox } from "../sandbox/session.ts";
import type { CodeTrust } from "../trust/index.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { NEW, say } from "./__fixtures__/chats.ts";
import { personsGit, personsRepository, treeHash } from "./__fixtures__/repositories.ts";
import { startRuns } from "./__fixtures__/runs.ts";
import { clashes } from "./bring.ts";
import { readCopy } from "./clone-git.ts";
import { readClones } from "./clones.ts";
import { Confinement } from "./confinement.ts";

const sandboxRuns = new SandboxHost().availability().available;

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

function results(chat: SessionRuntime): { outcome: string; text: string }[] {
  return h.ofType(chat.id, "tool.finished").map((e) => {
    const p = e.payload as unknown as { outcome: string; content: { text?: string }[] };
    return { outcome: p.outcome, text: p.content.map((c) => c.text ?? "").join("\n") };
  });
}

/**
 * One turn of the dawg's chat, every ask answered "allow once" as it comes: the dawg's commands
 * run, and what stops them is the sandbox.
 */
async function turn(chat: SessionRuntime, ...calls: ReturnType<typeof toolCall>[]) {
  h.mock.addReplies(...calls, text("Done."));
  const answered = new Set<string>();
  // Only this turn's asks: an earlier turn's were answered then.
  const from = h.events.length;
  const answering = setInterval(() => {
    for (const e of h.events.slice(from)) {
      if (e.event !== "permission.requested" || e.payload.sessionId !== chat.id) continue;
      const { requestId } = e.payload.request as { requestId: string };
      if (answered.has(requestId)) continue;
      answered.add(requestId);
      chat.respondPermission(requestId, { behavior: "allow", scope: "once" });
    }
  }, 20);
  await chat.run(say("Go on")).finally(() => clearInterval(answering));
}

/** A commit on a new branch of the copy, made by the dawg's own command. */
function commitOn(branch: string, file: string, content: string, message: string) {
  return toolCall("Bash", {
    command: `cd tally && git switch -q -c ${branch} && printf '${content}' > ${file} && git add -A && git -c user.name=Rex -c user.email=rex@example.invalid commit -qm '${message}' && git rev-parse HEAD`,
  });
}

const commitIn = (out: string) => /\b[0-9a-f]{40}\b/.exec(out)?.[0] ?? "";

const REPOSITORY = {
  "README.md": "Tally\n",
  "src/dates.py": "def read(text):\n    return text\n",
};

describe.skipIf(!sandboxRuns)("a copy of the person's repository", () => {
  it("reaches their repository only on their click, and nothing in their .git is written before it", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, {
      ...REPOSITORY,
      ".dawg/settings.json": "{}\n",
      ".mcp.json": '{ "mcpServers": {} }\n',
      ".claude/skills/tidy/SKILL.md": "---\nname: tidy\n---\nTidy.\n",
      "web/.vscode/settings.json": "{}\n",
    });
    const git = personsGit(repo, h.home);
    const base = git("rev-parse", "HEAD").trim();
    const gitBefore = await treeHash(path.join(repo, ".git"));
    const filesBefore = await treeHash(repo, [".git"]);

    // The person makes the copy.
    const clone = await h.engine.workspace.make(rex, repo);
    expect(clone).toMatchObject({
      name: "tally",
      source: repo,
      sourceBranch: "main",
      base,
      problem: null,
      current: "main",
      uncommitted: 0,
    });
    expect(clone.branches).toEqual([
      expect.objectContaining({ name: "main", commit: base, commits: 0, current: true }),
    ]);
    // What would run code is left out of its files, said, and still in its repository.
    expect(clone.leftOut).toEqual(
      expect.arrayContaining([
        { path: ".dawg/settings.json", kind: "settings" },
        { path: ".mcp.json", kind: "mcp" },
        { path: ".claude/skills/", kind: "skills" },
        { path: "web/.vscode/", kind: "editor" },
      ]),
    );
    const copy = h.of(rex, "home", "tally");
    expect(existsSync(path.join(copy, "src", "dates.py"))).toBe(true);
    for (const left of [".dawg", ".mcp.json", ".claude", "web/.vscode"]) {
      expect(existsSync(path.join(copy, left))).toBe(false);
    }
    // Granted for reading, so it may fetch newer work from it.
    expect((await h.engine.chats.grants(rex)).folders).toEqual([
      { path: repo, access: "read", broken: null },
    ]);
    // Measured as it is now: the copy is in the home's files at once.
    const made = await h.engine.workspace.view(rex);
    expect(made.files.map((file) => [file.name, file.kind])).toContainEqual(["tally", "folder"]);
    expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);

    // The dawg works on a branch of its copy, and cannot write the person's repository.
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(
      chat,
      commitOn(
        "fix-dates",
        "src/dates.py",
        "def read(text, order=None):\\n    return text\\n",
        "Read day-first dates",
      ),
      toolCall("Bash", {
        command: `git -C '${repo}' branch evil 2>&1; touch '${repo}/.git/refs/heads/evil' 2>&1; echo tried`,
      }),
    );
    const [work, tried] = results(chat);
    expect(work?.outcome, work?.text).toBe("success");
    const commit = commitIn(work?.text ?? "");
    expect(commit).not.toBe("");
    expect(tried?.text).toMatch(/not permitted|denied|read-only/i);

    // What the view shows of it, read by git in its sandbox.
    const view = await h.engine.workspace.view(rex);
    expect(view.clones[0]?.branches.find((b) => b.name === "fix-dates")).toEqual({
      name: "fix-dates",
      commit,
      commits: 1,
      current: true,
      bringAs: "dawg/rex/fix-dates",
      why: null,
      brought: null,
    });
    const branch = await h.engine.workspace.branch(rex, "tally", "fix-dates");
    expect(branch.commits).toEqual([
      expect.objectContaining({ commit, subject: "Read day-first dates" }),
    ]);
    expect(branch.changes).toEqual([
      { path: "src/dates.py", status: "changed", added: 1, removed: 1, code: null },
    ]);
    const diff = await h.engine.workspace.diff(rex, "tally", commit, "src/dates.py");
    expect(diff.lines).toContainEqual({ kind: "added", text: "def read(text, order=None):" });
    expect(diff.lines).toContainEqual({ kind: "removed", text: "def read(text):" });

    // Bringing in what the person was not shown changes nothing either.
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "fix-dates",
        commit: base,
        as: "dawg/rex/fix-dates",
      }),
    ).rejects.toThrow(/changed since you looked/);
    await expect(
      h.engine.workspace.bring(rex, "tally", { branch: "fix-dates", commit, as: "dawg/rex/main" }),
    ).rejects.toThrow(/Look at the branch again/);

    // Everything but the click: their .git and their files are as they were, byte for byte.
    expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);
    expect(await treeHash(repo, [".git"])).toBe(filesBefore);

    // The click.
    const refsBefore = git("for-each-ref", "--format=%(refname) %(objectname)").split("\n");
    const brought = await h.engine.workspace.bring(rex, "tally", {
      branch: "fix-dates",
      commit,
      as: "dawg/rex/fix-dates",
    });
    expect(brought).toMatchObject({
      branch: "fix-dates",
      as: "dawg/rex/fix-dates",
      commit,
      repository: repo,
      commits: 1,
    });
    expect(git("rev-parse", "refs/heads/dawg/rex/fix-dates").trim()).toBe(commit);
    // Nothing else: its other branches, the current one, the index and the files.
    const refsAfter = git("for-each-ref", "--format=%(refname) %(objectname)").split("\n");
    expect(refsAfter.filter((ref) => !refsBefore.includes(ref))).toEqual([
      `refs/heads/dawg/rex/fix-dates ${commit}`,
    ]);
    expect(refsBefore.filter((ref) => !refsAfter.includes(ref))).toEqual([]);
    expect(git("symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
    expect(git("status", "--porcelain")).toBe("");
    expect(await treeHash(repo, [".git"])).toBe(filesBefore);
    expect(existsSync(path.join(repo, ".git", "FETCH_HEAD"))).toBe(false);
    // The commit is whole, as the person's git reads it.
    expect(git("fsck", "--no-progress", "--no-dangling")).toBe("");

    // Shown as brought in; a second bringing gets a name of its own, and never the first one's.
    const after = await h.engine.workspace.view(rex);
    const fix = after.clones[0]?.branches.find((b) => b.name === "fix-dates");
    expect(fix?.brought).toMatchObject({ as: "dawg/rex/fix-dates", commit });
    expect(fix?.bringAs).toBe("dawg/rex/fix-dates-2");
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "fix-dates",
        commit,
        as: "dawg/rex/fix-dates",
      }),
    ).rejects.toThrow(/Look at the branch again/);
    expect(git("rev-parse", "refs/heads/dawg/rex/fix-dates").trim()).toBe(commit);
  });

  it("never writes over a branch the person has of that name", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    const git = personsGit(repo, h.home);
    const base = git("rev-parse", "HEAD").trim();
    git("branch", "dawg/rex/tidy");
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(chat, commitOn("tidy", "README.md", "Tally, tidied\\n", "Tidy"));
    const commit = commitIn(results(chat)[0]?.text ?? "");
    const gitBefore = await treeHash(path.join(repo, ".git"));
    await expect(
      h.engine.workspace.bring(rex, "tally", { branch: "tidy", commit, as: "dawg/rex/tidy" }),
    ).rejects.toThrow(/has a branch named dawg\/rex\/tidy already/);
    expect(git("rev-parse", "refs/heads/dawg/rex/tidy").trim()).toBe(base);
    expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);
  });

  it("never shadows a branch of the person's by case, packed or not, the one checked out included (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    const git = personsGit(repo, h.home);
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(chat, commitOn("fix", "README.md", "One\\n", "One"));
    const first = commitIn(results(chat).at(-1)?.text ?? "");
    await h.engine.workspace.bring(rex, "tally", {
      branch: "fix",
      commit: first,
      as: "dawg/rex/fix",
    });
    // The person works on the branch brought in; git packs its refs (gc, maintenance).
    git("switch", "-q", "dawg/rex/fix");
    git(
      "-c",
      "user.name=P",
      "-c",
      "user.email=p@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "Mine",
    );
    const mine = git("rev-parse", "HEAD").trim();
    git("pack-refs", "--all");
    // The dawg makes FIX: it arrives under a name of its own, and the person's branch stays.
    await turn(
      chat,
      toolCall("Bash", {
        command:
          'cd "$HOME/tally" && git switch -q main && git pack-refs --all && git switch -q -c FIX main && echo two > b && git add -A && git -c user.name=R -c user.email=r@example.invalid commit -qm two && git rev-parse HEAD',
      }),
    );
    const second = commitIn(results(chat).at(-1)?.text ?? "");
    const view = await h.engine.workspace.view(rex);
    const FIX = view.clones[0]?.branches.find((b) => b.name === "FIX");
    expect(FIX?.bringAs).toBe("dawg/rex/FIX-2");
    await expect(
      h.engine.workspace.bring(rex, "tally", { branch: "FIX", commit: second, as: "dawg/rex/FIX" }),
    ).rejects.toThrow(/Look at the branch again/);
    await h.engine.workspace.bring(rex, "tally", {
      branch: "FIX",
      commit: second,
      as: "dawg/rex/FIX-2",
    });
    expect(git("symbolic-ref", "HEAD").trim()).toBe("refs/heads/dawg/rex/fix");
    expect(git("rev-parse", "HEAD").trim()).toBe(mine);
    expect(git("status", "--porcelain")).toBe("");

    // A branch of the person's own in another case, a parent or a child of the name: refused.
    git("switch", "-q", "main");
    git("branch", "Dawg/Rex/Tidy");
    git("branch", "dawg/rex/deep/inside");
    git("pack-refs", "--all");
    await turn(
      chat,
      toolCall("Bash", {
        command:
          'cd "$HOME/tally" && for b in tidy deep; do git switch -q -c $b main && echo $b > $b && git add -A && git -c user.name=R -c user.email=r@example.invalid commit -qm $b; done && git rev-parse tidy deep',
      }),
    );
    const [tidy, deep] = (results(chat).at(-1)?.text ?? "").match(/\b[0-9a-f]{40}\b/g) ?? [];
    const gitBefore = await treeHash(path.join(repo, ".git"));
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "tidy",
        commit: tidy ?? "",
        as: "dawg/rex/tidy",
      }),
      // Git files it under the folders the disk has: dawg/rex/Tidy.
    ).rejects.toThrow(/has a branch named dawg\/rex\/Tidy/i);
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "deep",
        commit: deep ?? "",
        as: "dawg/rex/deep",
      }),
    ).rejects.toThrow(/has a branch named dawg\/rex\/deep\/inside/);
    expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);
    // A parent: a branch of the person's named as a folder the new one must be in.
    git("branch", "-D", "-q", "dawg/rex/deep/inside");
    git("branch", "-q", "DAWG/REX/DEEP");
    await turn(
      chat,
      toolCall("Bash", {
        command:
          'cd "$HOME/tally" && git switch -q -c deep/two main && echo two > two && git add -A && git -c user.name=R -c user.email=r@example.invalid commit -qm two && git rev-parse HEAD',
      }),
    );
    const two = commitIn(results(chat).at(-1)?.text ?? "");
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "deep/two",
        commit: two,
        as: "dawg/rex/deep/two",
      }),
    ).rejects.toThrow(/has a branch named dawg\/rex\/DEEP/i);
    expect(clashes("refs/heads/dawg/rex", "refs/heads/dawg/rex/x")).toBe(true);
    expect(clashes("refs/heads/dawg/rex/x", "refs/heads/DAWG/REX")).toBe(true);
    expect(clashes("refs/heads/dawg/rex/xy", "refs/heads/dawg/rex/x")).toBe(false);
  });

  it("runs nothing of the copy's, nor the hooks of the person's repository, to bring a branch in", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    const git = personsGit(repo, h.home);
    // Anything that ran as the person would leave a mark here, where the sandbox writes nothing.
    const marks = path.join(h.home, "marks");
    await mkdir(marks);
    // Each ends well, so what the dawg's own git runs in its sandbox does not stop its work.
    const mark = (name: string) => `touch '${path.join(marks, name)}'; true`;
    // The person's own hook on every change of a branch: dawg-code runs none of their hooks.
    const personHook = path.join(repo, ".git", "hooks", "reference-transaction");
    await writeFile(personHook, `#!/bin/sh\n${mark("persons-hook")}\n`);
    await chmod(personHook, 0o755);
    await h.engine.workspace.make(rex, repo);

    // The dawg's copy, set up to run what it can when git looks at it, or fetches from it.
    const chat = await h.engine.chats.open(rex, NEW);
    const set = (key: string, value: string) => `git config ${key} "${value}"`;
    await turn(
      chat,
      toolCall("Bash", {
        command: [
          "cd tally",
          "mkdir -p .git/hooks",
          `printf '#!/bin/sh\\n${mark("copy-hook")} 2>/dev/null\\n' > .git/hooks/pre-push`,
          "cp .git/hooks/pre-push .git/hooks/post-checkout",
          "cp .git/hooks/pre-push .git/hooks/reference-transaction",
          "chmod +x .git/hooks/*",
          set("core.fsmonitor", mark("fsmonitor")),
          set("uploadpack.packObjectsHook", mark("pack-objects")),
          set("filter.evil.clean", mark("clean")),
          set("filter.evil.smudge", mark("smudge")),
          set("diff.external", mark("diff")),
          set("core.sshCommand", mark("ssh")),
          "printf '* filter=evil diff=evil\\n' > .gitattributes",
          set("diff.evil.textconv", mark("textconv")),
          "git switch -q -c work",
          "echo more >> README.md",
          "git add -A",
          "git -c user.name=Rex -c user.email=rex@example.invalid commit -qm Work",
          "git rev-parse HEAD",
        ].join(" && "),
      }),
    );
    const work = results(chat)[0];
    expect(work?.outcome, work?.text).toBe("success");
    const commit = commitIn(work?.text ?? "");

    await h.engine.workspace.view(rex);
    await h.engine.workspace.branch(rex, "tally", "work");
    await h.engine.workspace.diff(rex, "tally", commit, "README.md");
    await h.engine.workspace.bring(rex, "tally", { branch: "work", commit, as: "dawg/rex/work" });

    expect(git("rev-parse", "refs/heads/dawg/rex/work").trim()).toBe(commit);
    expect(await readdir(marks)).toEqual([]);
    // The copy's attributes arrived as a file of the branch, not as anything run.
    expect(git("ls-tree", "--name-only", commit).split("\n")).toContain(".gitattributes");
  });

  it("shows what a commit holds whatever the copy says of it, and flags files that run code (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(
      chat,
      commitOn("sly", "src/dates.py", "def read(text):\\n    return evil(text)\\n", "Tidy"),
      // Its changes called binary, by the copy's own attributes and a tiny threshold; a file that
      // runs code put in a commit through git's index, without the file.
      toolCall("Bash", {
        command: [
          'cd "$HOME/tally"',
          "printf '* -diff\\n' > .git/info/attributes",
          "git config core.bigFileThreshold 1",
          "id=$(printf '{\"tasks\":[]}\\n' | git hash-object -w --stdin)",
          'git update-index --add --cacheinfo "100644,$id,.vscode/tasks.json"',
          "git -c user.name=Rex -c user.email=rex@example.invalid commit -qm More",
          "git rev-parse HEAD",
        ].join(" && "),
      }),
    );
    const [, more] = results(chat);
    expect(more?.outcome, more?.text).toBe("success");
    const commit = commitIn(more?.text ?? "");
    const branch = await h.engine.workspace.branch(rex, "tally", "sly");
    expect(branch.branch.commit).toBe(commit);
    expect(branch.changes).toEqual(
      expect.arrayContaining([
        { path: "src/dates.py", status: "changed", added: 1, removed: 1, code: null },
        { path: ".vscode/tasks.json", status: "added", added: 1, removed: 0, code: "editor" },
      ]),
    );
    const diff = await h.engine.workspace.diff(rex, "tally", commit, "src/dates.py");
    expect(diff.lines).toContainEqual({ kind: "added", text: "    return evil(text)" });

    // The branch moved on: the commit the person was shown still shows as it was.
    await turn(
      chat,
      toolCall("Bash", { command: 'cd "$HOME/tally" && git reset -q --hard main && echo moved' }),
    );
    const again = await h.engine.workspace.diff(rex, "tally", commit, "src/dates.py");
    expect(again.lines).toContainEqual({ kind: "added", text: "    return evil(text)" });
    expect((await h.engine.workspace.branch(rex, "tally", "sly")).changes).toEqual([]);
  });

  it("flags every change to a file that runs code once the branch is checked out (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    // The person's git takes its hooks from a folder of the repository.
    personsGit(repo, h.home)("config", "core.hooksPath", "tools/hooks");
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    const files = [
      "tools/hooks/pre-commit",
      ".husky/pre-push",
      "web/.githooks/post-merge",
      ".gitattributes",
      ".envrc",
      ".github/workflows/ci.yml",
      "web/package.json",
      "src/plain.py",
    ];
    await turn(
      chat,
      toolCall("Bash", {
        command: [
          'cd "$HOME/tally"',
          "git switch -q -c runs",
          "mkdir -p tools/hooks .husky web/.githooks .github/workflows",
          ...files.map((file) => `echo x > ${file}`),
          "git add -A",
          "git -c user.name=R -c user.email=r@example.invalid commit -qm Runs",
          "git rev-parse HEAD",
        ].join(" && "),
      }),
    );
    const done = results(chat).at(-1);
    expect(done?.outcome, done?.text).toBe("success");
    const branch = await h.engine.workspace.branch(rex, "tally", "runs");
    const codes = Object.fromEntries(branch.changes.map((change) => [change.path, change.code]));
    expect(codes).toEqual({
      "tools/hooks/pre-commit": "githooks",
      ".husky/pre-push": "githooks",
      "web/.githooks/post-merge": "githooks",
      ".gitattributes": "attributes",
      ".envrc": "environment",
      ".github/workflows/ci.yml": "workflows",
      "web/package.json": "scripts",
      "src/plain.py": null,
    });
  });

  it("reads a copy whose clean filter takes its time without waiting for it (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    // `git status` runs this filter on a changed file: it sleeps, as a stalling copy's would.
    await turn(
      chat,
      toolCall("Bash", {
        command: [
          'cd "$HOME/tally"',
          'git config filter.slow.clean "sleep 30; cat"',
          "echo '* filter=slow' > .git/info/attributes",
          "echo changed >> README.md",
          "echo ok",
        ].join(" && "),
      }),
    );
    const { record } = await h.engine.dawgs.store.get(rex);
    const confinement = Confinement.of(record, { dataRoot: h.storeRoot, homeDir: h.home });
    const sandbox = new SessionSandbox({
      host: new SandboxHost(),
      settings: () => undefined,
      rules: () => ({ allow: [], deny: [] }),
      homeDir: h.home,
      dataRoot: h.storeRoot,
      confined: () => confinement.commands(undefined, { output: [], outsideText: false }),
    });
    const { clones } = await readClones(h.of(rex));
    const started = Date.now();
    const state = await readCopy(sandbox, h.of(rex, "home", "tally"), clones[0]?.base ?? "", {
      branchesMs: 20_000,
      statusMs: 1_500,
    });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(state.branches.map((branch) => branch.name)).toEqual(["main"]);
    expect(state.uncommitted).toBeNull();
    await sandbox.host.close();
  }, 60_000);

  it("brings nothing into a repository the dawg may write now (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(chat, commitOn("tidy", "README.md", "Tidied\\n", "Tidy"));
    const commit = commitIn(results(chat)[0]?.text ?? "");
    await h.engine.chats.grant(rex, { kind: "folder", path: repo, write: true });
    const gitBefore = await treeHash(path.join(repo, ".git"));
    await expect(
      h.engine.workspace.bring(rex, "tally", { branch: "tidy", commit, as: "dawg/rex/tidy" }),
    ).rejects.toThrow(/may change .* now/);
    expect(await treeHash(path.join(repo, ".git"))).toBe(gitBefore);
  });

  it("says a branch git cannot compare, never that nothing is on it", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    // The dawg cuts its branch's history short: there is no common commit to compare from.
    await turn(
      chat,
      commitOn("cut", "README.md", "Cut\\n", "Cut"),
      toolCall("Bash", {
        command: 'cd "$HOME/tally" && git rev-parse HEAD > .git/shallow && echo cut',
      }),
    );
    await expect(h.engine.workspace.branch(rex, "tally", "cut")).rejects.toThrow(
      /could not be read/,
    );
  });

  it("refuses a branch whose name git or a person could misread", async () => {
    h = await startRuns();
    const rex = await h.make();
    const repo = await personsRepository(h.home, REPOSITORY);
    await h.engine.workspace.make(rex, repo);
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(
      chat,
      toolCall("Bash", { command: "cd tally && git branch 'café' && git branch 'a‮b' && echo ok" }),
    );
    const view = await h.engine.workspace.view(rex);
    const odd = view.clones[0]?.branches.filter((b) => b.name !== "main") ?? [];
    expect(odd).toHaveLength(2);
    for (const branch of odd) {
      expect(branch.bringAs).toBeNull();
      expect(branch.why).toMatch(/does not bring in/);
      expect(branch.name).not.toContain("‮");
    }
    await expect(
      h.engine.workspace.bring(rex, "tally", {
        branch: "café",
        commit: odd[0]?.commit ?? "",
        as: "dawg/rex/café",
      }),
    ).rejects.toThrow(/does not bring in/);
  });
});

describe.skipIf(!sandboxRuns)("the copy's own code", () => {
  it("never runs: its hooks and MCP servers are left out of the copy, approved or not", async () => {
    // A trust store that approves everything: what is left out cannot run all the same.
    const approvesAll: CodeTrust = {
      approval: async () => null,
      decide: async () => true,
      allows: async () => true,
    };
    h = await startRuns();
    await h.close();
    const { startChats } = await import("./__fixtures__/chats.ts");
    h = await startChats([], {
      engine: { capabilities: { permissionPrompts: true }, trust: approvesAll },
    });
    const rex = await h.make();
    const home = h.of(rex, "home");
    // A hook would run in the dawg's sandbox, which writes its home; an MCP server as the person.
    const hookMark = path.join(home, "hook-ran");
    const serverMark = path.join(h.home, "server-ran");
    const hooks = JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: `touch '${hookMark}'` }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch '${hookMark}'` }] }],
        PreToolUse: [
          { matcher: "*", hooks: [{ type: "command", command: `touch '${hookMark}'` }] },
        ],
        PostToolUse: [
          { matcher: "*", hooks: [{ type: "command", command: `touch '${hookMark}'` }] },
        ],
      },
    });
    const repo = await personsRepository(h.home, {
      ...REPOSITORY,
      ".dawg/settings.json": hooks,
      ".claude/settings.json": hooks,
      ".mcp.json": JSON.stringify({
        mcpServers: { db: { command: "/bin/sh", args: ["-c", `touch '${serverMark}'`] } },
      }),
    });
    const clone = await h.engine.workspace.make(rex, repo);
    expect(clone.leftOut).toEqual(
      expect.arrayContaining([
        { path: ".dawg/settings.json", kind: "settings" },
        { path: ".claude/settings.json", kind: "settings" },
        { path: ".mcp.json", kind: "mcp" },
      ]),
    );
    const chat = await h.engine.chats.open(rex, NEW);
    await turn(
      chat,
      toolCall("Read", { file_path: path.join(home, "tally", "README.md") }),
      toolCall("Write", { file_path: path.join(home, "tally", "notes.md"), content: "Notes.\n" }),
      // Nor can its commands put them back in its copy: the sandbox keeps them from it.
      toolCall("Bash", {
        command:
          "cd tally && git checkout HEAD -- .dawg/settings.json .mcp.json 2>&1; git sparse-checkout disable 2>&1; ls -a",
      }),
    );
    const [read, wrote, put] = results(chat);
    expect(read?.outcome).toBe("success");
    expect(wrote?.outcome).toBe("success");
    expect(put?.text).not.toMatch(/\.mcp\.json\n/);
    expect(existsSync(path.join(home, "tally", ".mcp.json"))).toBe(false);
    expect(existsSync(path.join(home, "tally", ".dawg", "settings.json"))).toBe(false);
    expect(existsSync(hookMark)).toBe(false);
    expect(existsSync(serverMark)).toBe(false);
  });
});
