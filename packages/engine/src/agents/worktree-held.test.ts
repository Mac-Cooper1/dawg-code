/**
 * Sandbox review, third round (2026-12-17): an agent's worktree that cannot be made in the sandbox
 * (a filter that downloads, as git-lfs does), and what is asked, said and left; and the two files
 * that keep worktrees out of git, where a sandboxed command had put a link.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { link, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest, PermissionResponse } from "@dawg/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "../runtime/__fixtures__/harness.ts";
import { git, repository } from "../sandbox/__fixtures__/commands.ts";
import { ownGitIsSandboxed } from "../sandbox/own-git.ts";
import { createAgentWorktree, finishAgentWorktree, WorktreeHeldError } from "./worktree.ts";
import { keepOutOfGit } from "./worktree-exclude.ts";

const sandboxed = await ownGitIsSandboxed();

/** Where the filter below gets the file's real contents, as git-lfs does from its server. */
let files: Server;
beforeAll(async () => {
  files = createServer((_request, response) => response.end("the big file\n"));
  await new Promise<void>((resolve) => files.listen(0, "127.0.0.1", resolve));
});
afterAll(() => {
  files.close();
});

let root: string;
let project: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-held-")));
  project = path.join(root, "project");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A repository whose one big file is a pointer that checking it out downloads. */
function downloading(dir: string): string {
  repository(dir);
  const { port } = files.address() as AddressInfo;
  const fetch = `sh -c 'cat >/dev/null; curl -sf --noproxy "*" http://127.0.0.1:${port}/'`;
  git(dir, "config", "filter.big.smudge", fetch);
  git(dir, "config", "filter.big.clean", "echo pointer");
  git(dir, "config", "filter.big.required", "true");
  writeFileSync(path.join(dir, ".gitattributes"), "*.big filter=big\n");
  writeFileSync(path.join(dir, "file.big"), "the big file\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "big");
  return dir;
}

/** What is there of worktrees and their branches. */
function left(dir: string) {
  return {
    folder: existsSync(path.join(dir, ".dawg", "worktrees", "one")),
    record: existsSync(path.join(dir, ".git", "worktrees", "one")),
    branch: git(dir, "branch", "--list", "dawg/*"),
  };
}
const NOTHING = { folder: false, record: false, branch: "" };

describe.skipIf(!sandboxed)("a worktree the sandbox holds back", () => {
  it("says why, leaves nothing, and is made outside it", async () => {
    downloading(project);
    const held = createAgentWorktree(project, "one", null, undefined, true);
    await expect(held).rejects.toThrow(WorktreeHeldError);
    await expect(held).rejects.toThrow(/such as the network: git-lfs does/);
    expect(left(project)).toEqual(NOTHING);
    const made = await createAgentWorktree(project, "one", null, undefined, false);
    expect(readFileSync(path.join(made.path, "file.big"), "utf8")).toBe("the big file\n");
    expect((await finishAgentWorktree(made, true)).kept).toBe(false);
    expect(left(project)).toEqual(NOTHING);
  });

  it("leaves nothing either when a hook fails once the files are there", async () => {
    repository(project);
    const hook = path.join(project, ".git", "hooks", "post-checkout");
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\ntouch '${root}/cache' || exit 3\n`);
    chmodSync(hook, 0o755);
    await expect(createAgentWorktree(project, "one", null, undefined, true)).rejects.toThrow(
      WorktreeHeldError,
    );
    expect(left(project)).toEqual(NOTHING);
  });

  it("never takes away a branch or folder that was there before", async () => {
    downloading(project);
    git(project, "branch", "dawg/one");
    await expect(createAgentWorktree(project, "one", null, undefined, true)).rejects.toThrow(
      /dawg\/one already exists/,
    );
    expect(git(project, "branch", "--list", "dawg/*")).toContain("dawg/one");
    git(project, "branch", "-D", "dawg/one");
    const mine = path.join(project, ".dawg", "worktrees", "one", "mine.txt");
    mkdirSync(path.dirname(mine), { recursive: true });
    writeFileSync(mine, "mine\n");
    await expect(createAgentWorktree(project, "one", null, undefined, true)).rejects.toThrow(
      /already exists/,
    );
    expect(readFileSync(mine, "utf8")).toBe("mine\n");
  });
});

describe.skipIf(!sandboxed)("an agent whose worktree the sandbox holds back", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  /** A session with the sandbox on, whose model starts an isolated agent; what was asked and said. */
  async function isolate(options: {
    answer?: PermissionResponse;
    sandbox?: object;
    mode?: "bypassPermissions";
  }) {
    h = await startHarness({
      engine: {
        subagents: true,
        capabilities: { permissionPrompts: options.answer !== undefined },
      },
      script: {
        lanes: {
          agent: { match: { lastUser: "Read it" }, replies: [text("It is big.")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", {
                description: "Read",
                prompt: "Read it",
                isolation: "worktree",
              }),
              text("ok"),
            ],
          },
        },
      },
    });
    downloading(h.project);
    const settings = path.join(h.home, ".dawg", "settings.json");
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ sandbox: { enabled: true, ...options.sandbox } }));
    const session = await h.engine.createSession({
      cwd: h.project,
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    });
    const asked: PermissionRequest[] = [];
    session.subscribe((event) => {
      if (event.event !== "permission.requested") return;
      const request = event.payload.request as PermissionRequest;
      asked.push(request);
      const { answer } = options;
      if (answer !== undefined) {
        setImmediate(() => session.respondPermission(request.requestId, answer));
      }
    });
    await session.run({ content: [{ type: "text", text: "Go" }] });
    const said = h
      .ofType(session.id, "tool.finished")
      .map((e) => (e.payload.content as { text?: string }[]).map((c) => c.text ?? "").join(""))
      .join("\n");
    const worktrees = path.join(h.project, ".dawg", "worktrees");
    return { asked, said, worktrees, branches: git(h.project, "branch", "--list", "dawg/*") };
  }

  it("asks on the usual card, and starts once the person says yes", async () => {
    const { asked, said } = await isolate({ answer: { behavior: "allow", scope: "once" } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      toolName: "Agent",
      title: "Make the agent's worktree outside the sandbox",
      reason: expect.stringMatching(/git-lfs does, for files that are not downloaded yet/),
      sandbox: { placement: "outside", reason: "retry" },
      onceOnly: true,
      suggestions: [],
    });
    expect(said).toContain("It is big.");
  });

  it("does not start when they say no, or when no one can be asked, and leaves nothing", async () => {
    const no = await isolate({ answer: { behavior: "deny", message: "Not now" } });
    expect(no.said).toMatch(/git-lfs does.*did not allow making it outside.*They said: Not now/s);
    expect(no.said).not.toContain("It is big.");
    expect(no.branches).toBe("");
    await h?.close();

    const nobody = await isolate({});
    expect(nobody.asked).toEqual([]);
    expect(nobody.said).toMatch(/git-lfs does.*no one can be asked here/s);
    expect(nobody.said).not.toContain("It is big.");
    expect(nobody.branches).toBe("");
  });

  it.each([
    { answered: true, who: "asks in the turn at work, where its card shows" },
    { answered: false, who: "ends with the reason where no one can be asked" },
  ])("in a turn a background agent's end woke, $who", async ({ answered }) => {
    h = await startHarness({
      engine: { subagents: true, capabilities: { permissionPrompts: answered } },
      script: {
        lanes: {
          // Ends once the turn that started it has, so its end wakes one.
          looking: {
            match: { lastUser: "Look around" },
            replies: [text("Nothing new.", { pacing: { firstEventDelayMs: 2_000 } })],
          },
          agent: { match: { lastUser: "Read it" }, replies: [text("It is big.")] },
          parent: {
            match: { lastUser: "Go" },
            replies: [
              toolCall("Agent", {
                description: "Look",
                prompt: "Look around",
                run_in_background: true,
              }),
              text("Started."),
            ],
          },
          woken: {
            match: { lastUser: "Background agent" },
            replies: [
              toolCall("Agent", {
                description: "Read",
                prompt: "Read it",
                isolation: "worktree",
              }),
              text("Told."),
            ],
          },
        },
      },
    });
    const harness = h;
    downloading(h.project);
    const settings = path.join(h.home, ".dawg", "settings.json");
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, JSON.stringify({ sandbox: { enabled: true } }));
    const session = await h.engine.createSession({ cwd: h.project });
    const cards: { turnId: unknown; pending: number }[] = [];
    session.subscribe((event) => {
      if (event.event !== "permission.requested") return;
      const request = event.payload.request as PermissionRequest;
      setImmediate(() => {
        cards.push({ turnId: event.payload.turnId, pending: session.pending().length });
        session.respondPermission(request.requestId, { behavior: "deny", message: "Not now" });
      });
    });
    await session.run({ content: [{ type: "text", text: "Go" }] });
    const woke = await harness.waitFor(
      (e) => e.event === "turn.started" && e.payload.wake === true,
      20_000,
    );
    const { turnId } = woke.payload;
    await harness.waitFor(
      (e) => e.event === "turn.finished" && e.payload.turnId === turnId,
      20_000,
    );
    expect(cards).toEqual(answered ? [{ turnId, pending: 1 }] : []);
    const said = JSON.stringify(harness.ofType(session.id, "tool.finished").at(-1)?.payload);
    expect(said).toContain(answered ? "They said: Not now" : "no one can be asked here");
    expect(git(h.project, "branch", "--list", "dawg/*")).toBe("");
  });

  it("keeps to settings that let nothing out, and to a mode that asks nothing", async () => {
    const strict = await isolate({
      answer: { behavior: "allow", scope: "once" },
      sandbox: { allowUnsandboxedCommands: false },
    });
    expect(strict.asked).toEqual([]);
    expect(strict.said).toContain("The settings allow nothing outside the sandbox.");
    await h?.close();
    const bypass = await isolate({ mode: "bypassPermissions" });
    expect(bypass.asked).toEqual([]);
    expect(bypass.said).toContain("It is big.");
  });
});

describe("keeping worktrees out of git", () => {
  const exclude = () => path.join(project, ".git", "info", "exclude");
  const folder = () => path.join(project, ".dawg", "worktrees");

  it("adds one line to the repository's own list, once", async () => {
    repository(project);
    for (let i = 0; i < 2; i++) {
      expect(await keepOutOfGit(project, path.join(project, ".git"))).toBe(folder());
    }
    const lines = readFileSync(exclude(), "utf8").split("\n");
    expect(lines.filter((line) => line === "/.dawg/worktrees/")).toHaveLength(1);
    expect(existsSync(path.join(folder(), ".gitignore"))).toBe(false);
  });

  it("writes through no link, and is kept out all the same", async () => {
    repository(project);
    const elsewhere = path.join(root, "elsewhere.txt");
    for (const put of [() => symlinkSync(elsewhere, exclude()), () => link(elsewhere, exclude())]) {
      writeFileSync(elsewhere, "theirs\n");
      await rm(exclude(), { force: true });
      await rm(path.join(project, ".dawg"), { recursive: true, force: true });
      mkdirSync(path.dirname(exclude()), { recursive: true });
      await put();
      const worktree = await createAgentWorktree(project, "one", null, undefined, sandboxed);
      expect(readFileSync(elsewhere, "utf8")).toBe("theirs\n");
      expect(git(project, "status", "--porcelain")).toBe("");
      await finishAgentWorktree(worktree, sandboxed);
    }
  });

  it("makes no worktree where a link in the project leads", async () => {
    repository(project);
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(path.join(project, ".dawg"));
    symlinkSync(elsewhere, folder());
    await expect(createAgentWorktree(project, "one")).rejects.toThrow(/is a link/);
    expect(existsSync(path.join(elsewhere, "one"))).toBe(false);
  });
});
