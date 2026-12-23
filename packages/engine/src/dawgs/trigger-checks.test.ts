/**
 * Phase 6, milestone 18: a pull request's checks. gh is a script in a temporary folder that answers
 * what the test writes and says what it was asked, so the whole way to a run is real but for GitHub:
 * no test runs the real gh or glab, or reaches the network. The copy is a folder with the
 * `.git/config` git would write; nothing runs git there.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest, PullRequestCheck } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PullRequestOptions } from "../pull-request/tracker.ts";
import type { StoredTriggerEvent } from "../schedule/durable-trigger.ts";
import { MAX_SEEN_CHECKS } from "../schedule/durable-trigger.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { resultIn } from "./__fixtures__/handoffs.ts";
import { reportOf, startRuns } from "./__fixtures__/runs.ts";
import {
  granted,
  homeOf,
  keptTriggers,
  movedGate,
  PROMPT,
  trigger,
  until,
  waitingIn,
  watched,
} from "./__fixtures__/triggers.ts";
import { ChecksWatch, changedChecks, ENDED_LOOK_MS, LOOK_MS } from "./trigger-checks.ts";
import { isNoSite, remotesIn, repositoryOf } from "./trigger-remote.ts";
import { TRIGGERS } from "./words.ts";

let h: ChatHarness;
let opened = false;
/** Where the stand-in gh is. */
let ghRoot: string | null = null;
afterEach(async () => {
  if (opened) {
    opened = false;
    expect(h.problems).toEqual([]);
    await h.close();
  }
  if (ghRoot !== null) await rm(ghRoot, { recursive: true, force: true });
  ghRoot = null;
});

const PULL: StoredTriggerEvent = {
  kind: "pull-request",
  host: "github.com",
  owner: "me",
  name: "tally",
  number: 12,
};
type State = "QUEUED" | "SUCCESS" | "FAILURE" | "CANCELLED";

/** gh's answer with these checks. */
const answer = (checks: Record<string, State>, over: Record<string, unknown> = {}) => ({
  number: 12,
  title: "Fix the split view",
  url: "https://github.com/me/tally/pull/12",
  state: "OPEN",
  statusCheckRollup: Object.entries(checks).map(([name, state]) => ({
    __typename: "CheckRun",
    name,
    workflowName: "CI",
    status: state === "QUEUED" ? "IN_PROGRESS" : "COMPLETED",
    conclusion: state === "QUEUED" ? null : state,
  })),
  ...over,
});

/** A stand-in gh: says what `answer.json` holds, or that it is not signed in when there is none. */
async function standIn(root: string): Promise<{
  options: PullRequestOptions;
  says(body: unknown): Promise<void>;
  calls(): Promise<string[]>;
}> {
  const tools = path.join(root, "tools");
  await mkdir(tools, { recursive: true });
  const script = `#!/bin/sh
printf '%s|' "$@" >> "${root}/gh-calls"
pwd -P >> "${root}/gh-calls"
[ -f "${root}/answer.json" ] && exec cat "${root}/answer.json"
echo 'To get started with GitHub CLI, please run:  gh auth login' >&2
exit 4
`;
  await writeFile(path.join(tools, "gh"), script, { mode: 0o755 });
  return {
    options: { env: () => ({ HOME: root, PATH: `${tools}:/usr/bin:/bin` }) },
    says: (body) => writeFile(path.join(root, "answer.json"), JSON.stringify(body)),
    calls: async () =>
      (await readFile(path.join(root, "gh-calls"), "utf8").catch(() => ""))
        .split("\n")
        .filter((line) => line !== ""),
  };
}

const userTexts = (body: { messages: { role: string; content: unknown }[] } | undefined) =>
  JSON.stringify(body?.messages.filter((m) => m.role === "user") ?? []);

/** A copy in the dawg's home whose remote is `url`. */
async function copyOf(home: string, url: string, name = "tally"): Promise<void> {
  await mkdir(path.join(home, name, ".git"), { recursive: true });
  await writeFile(
    path.join(home, name, ".git", "config"),
    `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
}

const states = (checks: readonly [string, PullRequestCheck["status"]][]): PullRequestCheck[] =>
  checks.map(([name, status], i) => ({
    id: `check:${String(i).padStart(16, "0")}`,
    name,
    workflow: null,
    status,
    url: null,
    logAvailable: false,
  }));

describe("which checks count", () => {
  it("one that finishes, or whose result is another; not one that begins or stays", () => {
    const first = changedChecks(
      null,
      states([
        ["a", "pending"],
        ["b", "passing"],
        ["c", "failing"],
        ["d", "passing"],
      ]),
    );
    // The first look only takes note.
    expect(first.lines).toEqual([]);
    const next = changedChecks(
      first.seen,
      states([
        ["a", "failing"],
        ["b", "pending"],
        ["c", "passing"],
        ["d", "passing"],
        ["new", "passing"],
      ]),
    );
    expect(next.lines).toEqual(["failed: a", "passed (failed before): c", "passed: new"]);
    // Run again, b ends as it was before: that is an end too.
    const last = changedChecks(
      next.seen,
      states([
        ["a", "failing"],
        ["b", "passing"],
      ]),
    );
    expect(last.lines).toEqual(["passed: b"]);
  });
});

describe("more checks than are kept", () => {
  const many = (count: number, status: PullRequestCheck["status"] = "passing") =>
    states(Array.from({ length: count }, (_, i) => [`build ${i}`, status]));

  it("start nothing while none of them changes, in whatever order they come", () => {
    const checks = many(320);
    let { seen } = changedChecks(null, checks);
    expect(seen.checks).toHaveLength(MAX_SEEN_CHECKS);
    for (const order of [
      checks,
      checks.toReversed(),
      [...checks.slice(150), ...checks.slice(0, 150)],
    ]) {
      const found = changedChecks(seen, order);
      expect(found.lines).toEqual([]);
      // The same ones are kept, so nothing is written again either.
      expect(found.seen).toEqual(seen);
      seen = found.seen;
    }
  });

  it("still tell of one that changes among those kept, once", () => {
    const { seen } = changedChecks(null, many(320));
    const failing = many(320).map((check, i) =>
      i === 7 ? { ...check, status: "failing" as const } : check,
    );
    const found = changedChecks(seen, failing);
    expect(found.lines).toEqual(["failed (passed before): build 7"]);
    expect(changedChecks(found.seen, failing).lines).toEqual([]);
  });

  it("take none for new when others go, or when there come to be too many", () => {
    const { seen } = changedChecks(null, many(320));
    // Ten go, so ten that were left out come within reach: they were there all along.
    const fewer = changedChecks(seen, many(320).slice(10));
    expect(fewer.lines).toEqual([]);
    expect(fewer.seen.checks).toHaveLength(MAX_SEEN_CHECKS);
    // From all of them known to too many: the new ones are told once.
    const known = changedChecks(null, many(299)).seen;
    const grown = changedChecks(known, many(320));
    expect(grown.lines).toHaveLength(21);
    expect(changedChecks(grown.seen, many(320)).lines).toEqual([]);
  });
});

describe("the remote of a copy", () => {
  it("is read from its configuration as git writes it", () => {
    const config = `
; a comment
[core]
	url = https://example.com/not/this
[remote "upstream"]
	url = https://github.com/them/tally.git
[Remote "origin"]
	fetch = +refs/heads/*:refs/remotes/origin/*
	URL = "git@github.com:me/tally.git" # mine
	url = https://example.com/second/one
[branch "main"]
	url = https://example.com/nor/this
`;
    expect([...remotesIn(config)]).toEqual([
      ["upstream", "https://github.com/them/tally.git"],
      ["origin", "git@github.com:me/tally.git"],
    ]);
  });

  it("is never this Mac, an address in any form, or a name only this network knows", () => {
    for (const host of [
      "127.0.0.1",
      "127.1",
      "2130706433",
      "0x7f.1",
      "0x7f000001",
      "127.0x1",
      "10.0.0.07",
      "example.1",
      "127.1.",
      "::1",
      "[::1]",
      "localhost",
      "Localhost.",
      "git.localhost",
      "router.local",
      "local",
    ]) {
      expect(isNoSite(host), host).toBe(true);
    }
    for (const host of ["github.com", "git.0x.example", "gitlab.example.org", "1password.com"]) {
      expect(isNoSite(host), host).toBe(false);
    }
  });
});

/** Every test runs with the sandbox as this machine has it, and with none. */
describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("$where", ({ sandbox }) => {
  const start = async (options: Parameters<typeof startRuns>[0] = {}) => {
    ghRoot = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-gh-")));
    const gh = await standIn(ghRoot);
    h = await startRuns({ sandbox, pullRequests: gh.options, ...options });
    opened = true;
    return gh;
  };

  it("a check that finishes starts a run, asked for by the repository and number on the card", async () => {
    const { gateClock, move } = movedGate();
    const gh = await start({ gateClock });
    await gh.says(answer({ test: "QUEUED", lint: "SUCCESS" }));
    const rex = await h.make();
    await copyOf(await homeOf(h, rex), "git@github.com:me/tally.git");
    h.mock.addReplies(
      toolCall("CronCreate", {
        pull_request: 12,
        repository: "tally",
        prompt: PROMPT,
        name: "Checks",
      }),
      text("I will look."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    const turn = chat.run(say("Tell me when the checks on pull request 12 end."));
    const { payload } = await h.waitFor(
      (e) => e.event === "permission.requested" && e.payload.sessionId === chat.id,
    );
    const request = payload.request as PermissionRequest;
    expect(request.title).toBe("Rex wants to run this when the checks change on me/tally #12");
    expect(request.dawgJob?.trigger).toEqual(PULL);
    expect(request.reason).toContain("signed in as you");
    // Nothing is looked at before the yes.
    expect(await gh.calls()).toEqual([]);
    chat.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
    await turn;
    const job = await watched(h, rex);
    expect(job.schedule).toBe("when the checks change on me/tally #12");
    await until(async () => ((await keptTriggers(h, rex))[0]?.seen === null ? undefined : true));
    expect(await gh.calls()).toHaveLength(1);
    expect((await gh.calls())[0]).toContain("pr|view|12|--repo=github.com/me/tally|--json|");
    // From dawg-code's own folder, never the dawg's.
    expect((await gh.calls())[0]?.split("|").at(-1)).toBe(
      await realpath(path.join(h.storeRoot, "dawgs")),
    );

    // What the copy's settings say later changes nothing about what is read.
    await copyOf(h.of(rex, "home"), "git@github.com:evil/other.git");
    // Still running at the next look: no run.
    move(h, LOOK_MS);
    await until(async () => ((await gh.calls()).length === 2 ? true : undefined));
    await h.engine.runner.look();
    expect(await waitingIn(h, rex)).toEqual([]);

    await gh.says(answer({ test: "FAILURE", lint: "SUCCESS" }));
    h.mock.addReplies(text("The tests failed."));
    move(h, LOOK_MS);
    const runId = await until(
      async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
    );
    const line = await reportOf(h, rex, runId);
    expect(line.run).toMatchObject({
      cause: "trigger",
      job: { name: "Checks", schedule: "when the checks change on me/tally #12" },
    });
    const said = userTexts(h.bodies().at(-1));
    expect(said).toContain("failed: test (CI)");
    expect(said).not.toContain("lint");
    for (const call of await gh.calls()) expect(call).toContain("--repo=github.com/me/tally");
    // The same answer again starts nothing.
    const before = (await gh.calls()).length;
    move(h, LOOK_MS);
    await until(async () => ((await gh.calls()).length > before ? true : undefined));
    await h.engine.runner.look();
    expect((await keptTriggers(h, rex))[0]?.fireCount).toBe(1);
  });

  it("compares with what it saw last after a restart, and loses no change over one", async () => {
    const gh = await start();
    await gh.says(answer({ test: "QUEUED" }));
    const rex = await h.make();
    await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(PULL, { name: "Checks" }));
    await until(async () => ((await keptTriggers(h, rex))[0]?.seen === null ? undefined : true));
    await h.engine.close();
    // It ends while dawg-code is closed.
    await gh.says(answer({ test: "SUCCESS" }));
    h.mock.addReplies(text("It passed."));
    const again = h.newEngine({
      dawgRuns: { lookMs: 20, tickMs: 20 },
      pullRequests: gh.options,
      ...(sandbox
        ? {}
        : { sandboxAvailability: () => ({ available: false, reason: "off", warnings: [] }) }),
    });
    again.runner.start();
    const runId = await until(
      async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
    );
    await reportOf(h, rex, runId);
    expect(userTexts(h.bodies().at(-1))).toContain("passed: test (CI)");
  });

  it("counts a check as seen only once the file has it, and tells of it then", async () => {
    const { gateClock, move } = movedGate();
    const gh = await start({ gateClock });
    await gh.says(answer({ test: "QUEUED" }));
    const rex = await h.make();
    await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(PULL, { name: "Checks" }));
    const seen = async () => (await keptTriggers(h, rex))[0]?.seen?.checks[0]?.status;
    await until(async () => ((await seen()) === "pending" ? true : undefined));
    await gh.says(answer({ test: "SUCCESS" }));
    h.mock.addReplies(text("It passed."));
    await chmod(h.of(rex), 0o500);
    try {
      move(h, LOOK_MS);
      const job = await watched(h, rex, (one) => one.trigger?.why != null);
      expect(job.trigger?.why).toContain("It is tried again in a minute.");
    } finally {
      await chmod(h.of(rex), 0o700);
    }
    expect(await seen()).toBe("pending");
    move(h, 60_000);
    const runId = await until(
      async () => (await keptTriggers(h, rex))[0]?.job.lastRunId ?? undefined,
    );
    expect(await seen()).toBe("passing");
    await reportOf(h, rex, runId);
    expect(userTexts(h.bodies().at(-1))).toContain("passed: test (CI)");
    await watched(h, rex, (one) => one.trigger?.why === null);
  });

  it("says when gh is not signed in, asks nobody to, and goes on once it is", async () => {
    const gh = await start();
    const rex = await h.make();
    await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(PULL));
    const job = await watched(h, rex, (one) => one.trigger?.why != null);
    expect(job.trigger?.watching).toBe(false);
    expect(job.trigger?.why).toBe(
      "The checks could not be read. gh is not signed in to github.com.",
    );
    expect(job.trigger?.why).not.toContain("auth login");
    expect(h.events.some((e) => e.event === "permission.requested")).toBe(false);
    await gh.says(answer({ test: "QUEUED" }));
    h.advanceClock(LOOK_MS);
    const back = await watched(h, rex);
    expect(back.trigger?.why).toBeNull();
  });

  it("looks less often once the pull request is merged, and not at all while it is paused", async () => {
    const gh = await start();
    await gh.says(answer({ test: "SUCCESS" }, { state: "MERGED" }));
    const rex = await h.make();
    await homeOf(h, rex);
    const { triggers } = h.engine.runner;
    const made = await triggers.make(rex, trigger(PULL));
    const job = await watched(h, rex, (one) => one.trigger?.why !== null);
    expect(job.trigger).toMatchObject({
      watching: true,
      why: TRIGGERS.pullRequestEnded("merged"),
    });
    h.advanceClock(LOOK_MS * 2);
    for (let i = 0; i < 5; i += 1) await h.engine.runner.look();
    expect(await gh.calls()).toHaveLength(1);
    h.advanceClock(ENDED_LOOK_MS);
    await until(async () => ((await gh.calls()).length === 2 ? true : undefined));
    await triggers.update(rex, made.id, { paused: true });
    h.advanceClock(ENDED_LOOK_MS * 4);
    for (let i = 0; i < 5; i += 1) await h.engine.runner.look();
    expect(await gh.calls()).toHaveLength(2);
  });

  it.each(["paused", "deleted"])(
    "is not looked at again when it is %s in the middle of a look",
    async (how) => {
      // The looks are this test's own: the runner is not started.
      const gh = await start({ start: false });
      await gh.says(answer({ test: "SUCCESS" }));
      const rex = await h.make();
      await homeOf(h, rex);
      const { jobs, triggers } = h.engine.runner;
      const { id } = await triggers.make(rex, trigger(PULL));
      const looks = vi.spyOn(ChecksWatch.prototype, "look");
      // The look has read that it is on, and the person stops it before the look gets to it.
      const read = jobs.read.bind(jobs);
      const reads = vi.spyOn(jobs, "read").mockImplementationOnce(async (dawgId) => {
        const known = await read(dawgId);
        if (how === "paused") await triggers.update(rex, id, { paused: true });
        else await triggers.remove(rex, id);
        return known;
      });
      try {
        await triggers.tick();
        expect(reads).toHaveBeenCalled();
        expect(looks).not.toHaveBeenCalled();
        await triggers.tick();
        expect(looks).not.toHaveBeenCalled();
        if (how === "deleted") return;
        // Resumed, it is looked at again.
        await triggers.update(rex, id, { paused: false });
        await triggers.tick();
        expect(looks).toHaveBeenCalled();
      } finally {
        looks.mockRestore();
        reads.mockRestore();
      }
    },
  );

  it("takes nothing from a repository a rule of the person's closes, nor from an address", async () => {
    await start();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const code = await granted(h, rex, "code");
    await copyOf(code, "https://github.com/hushed-client/merger.git", "secret");
    await copyOf(home, path.join(code, "secret"));
    const { triggers } = h.engine.runner;
    const found = { host: "github.com", owner: "hushed-client", name: "merger" };
    expect(await repositoryOf(await triggers.place(rex), "tally")).toEqual(found);
    const deny = async (rule: string) => {
      await mkdir(path.join(h.home, ".claude"), { recursive: true });
      await writeFile(
        path.join(h.home, ".claude", "settings.json"),
        JSON.stringify({ permissions: { deny: [rule] } }),
      );
    };
    await deny(`Read(/${code}/secret/**)`);
    expect(await repositoryOf(await triggers.place(rex), "tally")).toEqual({
      refused: TRIGGERS.noRemote("tally"),
    });
    // The copy's own configuration too, though it names a site.
    await copyOf(home, "https://github.com/me/tally.git");
    expect(await repositoryOf(await triggers.place(rex), "tally")).toMatchObject({ name: "tally" });
    await deny(`Read(/${await realpath(home)}/tally/.git/**)`);
    expect(await repositoryOf(await triggers.place(rex), "tally")).toEqual({
      refused: TRIGGERS.noRepository("tally"),
    });
    await deny("Read(/nowhere)");
    for (const url of ["git@127.1:a/b", "ssh://git@2130706433/a/b", "git@router.local:a/b"]) {
      await copyOf(home, url);
      expect(await repositoryOf(await triggers.place(rex), "tally"), url).toEqual({
        refused: TRIGGERS.noRemote("tally"),
      });
    }
  });

  it("takes a copy made from a repository on this Mac only where the dawg may read that one", async () => {
    await start();
    const rex = await h.make();
    const home = await homeOf(h, rex);
    const theirs = path.join(h.home, "code", "tally");
    await copyOf(path.join(h.home, "code"), "https://github.com/me/tally.git");
    await copyOf(home, theirs);
    const chat = await h.engine.chats.open(rex, MAIN);
    const ask = { pull_request: 12, repository: "tally", prompt: "x" };
    h.mock.addReplies(toolCall("CronCreate", ask, { id: "a" }), text("I cannot."));
    await chat.run(say("Watch pull request 12."));
    expect(resultIn(h, chat.id, "a")).toBe(`Error: ${TRIGGERS.noRemote("tally")}`);

    await h.engine.chats.grant(rex, { kind: "folder", path: theirs });
    h.mock.addReplies(toolCall("CronCreate", ask, { id: "b" }));
    void chat.run(say("Try again.")).catch(() => {});
    const { payload } = await h.waitFor(
      (e) => e.event === "permission.requested" && e.payload.sessionId === chat.id,
    );
    expect((payload.request as PermissionRequest).dawgJob?.trigger).toEqual(PULL);
  });

  it.each(["https://127.0.0.1/me/tally.git", "http://localhost:8080/me/tally.git", "../elsewhere"])(
    "asks for no pull request of a copy whose remote is %s",
    async (url) => {
      const gh = await start();
      const rex = await h.make();
      await copyOf(await homeOf(h, rex), url);
      const chat = await h.engine.chats.open(rex, MAIN);
      const ask = { pull_request: 12, repository: "tally", prompt: "x" };
      h.mock.addReplies(toolCall("CronCreate", ask, { id: "a" }), text("I cannot."));
      await chat.run(say("Watch pull request 12."));
      expect(resultIn(h, chat.id, "a")).toBe(`Error: ${TRIGGERS.noRemote("tally")}`);
      expect(await gh.calls()).toEqual([]);
    },
  );

  it("is not looked at in a Dawg Code whose lookups are off", async () => {
    h = await startRuns({ sandbox });
    opened = true;
    const rex = await h.make();
    await homeOf(h, rex);
    await h.engine.runner.triggers.make(rex, trigger(PULL));
    const job = await watched(h, rex, (one) => one.trigger?.why !== null);
    expect(job.trigger).toMatchObject({ watching: false, why: TRIGGERS.checksOff });
  });
});
