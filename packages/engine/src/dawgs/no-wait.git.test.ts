/**
 * Phase 6, milestones 14 and 17, with dawg-code's own git in a sandbox (2026-12-17): a handoff that
 * did not wait runs in a home that is a repository. The teammate's commands use git there as ever,
 * in its sandbox; dawg-code runs none there, so what that repository's config names never runs as
 * the person. And neither the run nor the turn its report wakes makes an isolated agent: a dawg's
 * session makes no worktree, said at once, so nothing stops on a card nobody is there to see.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SandboxHost } from "../sandbox/runtime.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { bodiesOf, grantHandoffs, handoffsIn, laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import { reportOf, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { GRANTS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const later = {
  toolCalls: [
    {
      id: "later",
      name: "DawgSend",
      arguments: { to: "scout", message: "Look into it.", wait: false },
    },
  ],
};
const isolated = toolCall("Agent", {
  description: "look",
  prompt: "Look at it.",
  subagent_type: "general-purpose",
  isolation: "worktree",
});

/** Git as the person runs it, with what the repository's config would start switched off. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: cwd },
  }).trim();
}
const AS = ["-c", "user.name=T", "-c", "user.email=t@example.invalid"];

/** Waits for the turn a report woke in a chat to end. */
async function wokenTurnEnds(sessionId: string): Promise<void> {
  const woke = await h.waitFor(
    (e) =>
      e.event === "turn.started" && e.payload.sessionId === sessionId && e.payload.wake === true,
    20_000,
  );
  await h.waitFor(
    (e) =>
      e.event === "turn.finished" &&
      e.payload.sessionId === sessionId &&
      e.payload.turnId === woke.payload.turnId,
    20_000,
  );
}

// With the sandbox only where it runs, which CI's Linux runner does not.
const sandboxRuns = new SandboxHost().availability().available;

describe.each(
  [
    { sandbox: true, where: "with the sandbox" },
    { sandbox: false, where: "where the sandbox cannot run" },
  ].filter(({ sandbox }) => sandboxRuns || !sandbox),
)("a handoff that did not wait, in a home that is a repository, $where", ({ sandbox }) => {
  async function team() {
    // Where the sandbox cannot run a command asks first: shown on the roster, and given up on soon.
    h = await startRuns({ share: true, sandbox, ...(sandbox ? {} : { waitMs: 1_500 }) });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    // Made with its first run otherwise; a repository from an earlier one is there already.
    const home = h.of(scout, "home");
    await mkdir(home, { recursive: true, mode: 0o700 });
    return { rex, scout, home };
  }

  it("commits there by its own command, and dawg-code runs no git there", async () => {
    const { rex, scout, home } = await team();
    const ran = path.join(h.project, "ran");
    git(home, "init", "-q");
    await writeFile(path.join(home, "notes.md"), "Plans.\n");
    git(home, "add", "notes.md");
    git(home, ...AS, "commit", "-q", "-m", "A subject for nobody");
    git(home, "config", "core.fsmonitor", `echo ran >> '${ran}'; false #`);

    laneFor(h, "rex", "rex", later, text("Handed."), text("Noted."));
    laneFor(
      h,
      "scout",
      "scout",
      toolCall("Bash", {
        command: `printf 'Found.\\n' > found.md && git add found.md && git ${AS.join(" ")} commit -qm 'Found it'`,
      }),
      text("Committed."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Have Scout look."));
    if (!sandbox) {
      await vi.waitFor(
        async () =>
          expect(await stateOf(h, scout)).toMatchObject({
            state: "needs-you",
            stateDetail: "run a command",
          }),
        { timeout: 10_000 },
      );
    }
    const { report } = await reportOf(h, scout, handoffsIn(h, chat.id)[0]?.dawg?.runId as string);
    expect(report).toMatchObject({ answer: "Committed." });
    expect(report.unanswered).toHaveLength(sandbox ? 0 : 1);
    await wokenTurnEnds(chat.id);
    await chat.waitForIdle();

    // Its own command's commit is there; where the sandbox cannot run, neither does the command.
    const subjects = git(home, "log", "--format=%s").split("\n");
    expect(subjects).toEqual([...(sandbox ? ["Found it"] : []), "A subject for nobody"]);
    expect(git(home, "status", "--porcelain")).toBe("");
    // dawg-code read nothing of the repository for the run, and its command never ran as the person.
    expect(JSON.stringify(bodiesOf(h, "scout")[0])).not.toContain("A subject for nobody");
    expect(existsSync(ran)).toBe(false);
  });

  it("starts no isolated agent, in the run or in the turn it wakes, and stops on no card", async () => {
    const { rex, scout, home } = await team();
    git(home, "init", "-q");
    git(home, ...AS, "commit", "-q", "--allow-empty", "-m", "First");
    laneFor(h, "rex", "rex", later, text("Handed."), isolated, text("On my own then."));
    laneFor(h, "scout", "scout", isolated, text("Looked myself."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Have Scout look."));
    const { report } = await reportOf(h, scout, handoffsIn(h, chat.id)[0]?.dawg?.runId as string);
    expect(report).toMatchObject({
      outcome: "finished",
      answer: "Looked myself.",
      unanswered: [],
    });
    await wokenTurnEnds(chat.id);
    await chat.waitForIdle();
    for (const lane of ["scout", "rex"]) {
      expect(JSON.stringify(bodiesOf(h, lane).at(-1)), lane).toContain(GRANTS.noWorktree);
    }
    expect(h.events.filter((e) => e.event === "permission.requested")).toEqual([]);
    for (const dawg of [scout, rex]) {
      expect(existsSync(h.of(dawg, "home", ".dawg", "worktrees"))).toBe(false);
    }
    expect(git(home, "branch", "--list", "dawg/*")).toBe("");
  });
});
