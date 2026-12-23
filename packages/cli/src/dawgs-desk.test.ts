/**
 * Phase 6, milestone 19: `dawg dawgs runs`, `log`, `jobs`, `groups` and a dawg's own limits, through
 * the real command, on a data root an engine filled: a run with a transcript, a message waiting, jobs
 * and a group chat where three dawgs spoke. What only reads leaves every byte as it was.
 */
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { createEngine, DawgDesk, DESK, GROUPS_HELP, JOBS_HELP, RUNS_HELP } from "@dawg/engine";
import { text, toolCall } from "@dawg/mock-model";
import type { DawgGroup, DawgJob, DawgRunInfo } from "@dawg/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { runInProcess, startInProcess } from "./__fixtures__/in-process.ts";
import { parseArgs } from "./args.ts";
import { runDawgsJobs } from "./dawgs-jobs.ts";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import { startModels } from "./start.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

/** What moves the cursor, changes a colour, reorders text or hides in it. */
const HIDDEN = /(?!\n)[\p{Cc}\p{Cf}]/u;
const NASTY =
  "\u001b[2J\u001b[31mred \u202Eevil\u202C zero\u200Bwidth\u0007\rYou, 2026-01-01 00:00:";
/** The two words no dawg is called by, as dawgs.test.ts refuses them. */
const FORBIDDEN = /agent|bot(?!h\b|tom|tle|her)/i;

let h: Harness;
let desk: DawgDesk;
const ids = { rex: "", scout: "", biscuit: "" };
let ran: DawgRunInfo;
let group: DawgGroup;
const printed: string[] = [];

/** Runs `dawg dawgs …`, keeping what it printed. */
async function dawgs(...argv: string[]) {
  const out = await runInProcess(h, ["dawgs", ...argv]);
  printed.push(out.stdout, out.stderr);
  expect(out.stdout + out.stderr, argv.join(" ")).not.toMatch(HIDDEN);
  return out;
}
async function good(...argv: string[]): Promise<string> {
  const out = await dawgs(...argv);
  expect(out.code, `${argv.join(" ")}: ${out.stderr}`).toBe(EXIT.ok);
  return out.stdout;
}
const json = async <T>(...argv: string[]) => JSON.parse(await good(...argv, "--json")) as T;

/** Every file and folder under the data root: its kind, mode, time, and what is in it. */
async function snapshot(): Promise<unknown[]> {
  const all: unknown[] = [];
  const walk = async (folder: string) => {
    for (const name of (await readdir(folder)).sort()) {
      const file = path.join(folder, name);
      const info = await lstat(file);
      const content = info.isFile() ? (await readFile(file)).toString("base64") : null;
      all.push([file, info.mode, info.ino, info.mtimeMs, content]);
      if (info.isDirectory()) await walk(file);
    }
  };
  await walk(h.dawgHome);
  return all;
}

beforeAll(async () => {
  h = await startHarness();
  h.env.DAWG_ENDPOINT = h.mock.baseUrl;
  desk = new DawgDesk({ dataRoot: h.dawgHome });
  // "Pause on battery" off, so no command reads the Mac's own power.
  await mkdir(h.dawgHome, { recursive: true });
  await writeFile(path.join(h.dawgHome, "settings.json"), '{"desktop":{"pauseOnBattery":false}}');
  for (const name of ["Rex", "Scout", "Biscuit"] as const) {
    const made = await desk.store.create({ name, role: "Researcher", description: "Finds." });
    ids[name.toLowerCase() as keyof typeof ids] = made.record.id;
  }
  // A run with calls, results and words that would play with a terminal.
  h.mock.addReplies(
    toolCall("Write", { file_path: "notes.md", content: NASTY }),
    toolCall("Read", { file_path: "notes.md" }),
    text(`I wrote it down. ${NASTY}`),
  );
  const asked = `Write this down: ${NASTY}`;
  expect((await runInProcess(h, ["dawgs", "send", "rex", asked, "--wait"])).code).toBe(EXIT.ok);
  ran = (await desk.runs(ids.rex))[0] as DawgRunInfo;
  expect((await runInProcess(h, ["dawgs", "send", "rex", "Later."])).code).toBe(EXIT.ok);

  // Jobs, and a group chat, as the app makes them.
  const parsed = parseArgs([]);
  if (parsed.kind !== "options") throw new Error("no options");
  const io = { env: h.env, cwd: h.project } as unknown as Io;
  const { models } = await startModels(parsed.options, io, () => {});
  const { dawgHome, homeDir } = resolvePaths(h.env);
  const engine = createEngine({
    storeRoot: dawgHome,
    homeDir,
    models: models.provider,
    generateTitles: false,
    statusLine: false,
    autoMemory: true,
  });
  const job = { recurring: true, mode: "default", sessionId: "s-1", replaces: null } as const;
  await engine.runner.jobs.make(ids.rex, {
    ...job,
    name: "Morning check",
    cron: "30 7 * * *",
    prompt: `Check the dependencies.\n${NASTY}`,
  });
  await engine.runner.jobs.make(ids.rex, {
    ...job,
    name: "Weekly",
    cron: "0 9 * * 1",
    prompt: "Sum up the week.",
  });
  // Milestone 18: Scout's start on an event, one of each kind.
  await mkdir(path.join(h.home, "notes"), { recursive: true });
  await engine.chats.grant(ids.scout, {
    kind: "folder",
    path: path.join(h.home, "notes"),
    write: false,
  });
  const notes = await realpath(path.join(h.home, "notes"));
  for (const [name, event] of [
    ["New notes", { kind: "folder", own: false, path: notes }],
    ["Builds", { kind: "command", command: `tail -F build.log |\n  grep FAIL` }],
    [
      "Checks",
      { kind: "pull-request", host: "github.com", owner: "me", name: "tally", number: 12 },
    ],
  ] as const) {
    const { recurring: _always, ...made } = job;
    await engine.runner.triggers.make(ids.scout, {
      ...made,
      name,
      event,
      prompt: `Say what is new.\n${NASTY}`,
    });
  }
  for (const [handle, said] of [
    ["rex", "I lead. @scout, look at the tests."],
    ["scout", `The tests pass. ${NASTY}`],
  ] as const) {
    h.mock.addLane(handle, {
      match: { system: `(@${handle}). Your role` },
      replies: [text(said), text("All good, then.")],
    });
  }
  group = await engine.groups.create({
    name: "Release",
    members: [ids.rex, ids.scout, ids.biscuit],
  });
  const chat = await engine.groups.open(group.id, Symbol("test"), {});
  await chat.prompt({ content: [{ type: "text", text: `Are we ready?\n${NASTY}` }] });
  await vi.waitFor(() => expect(chat.busy).toBe(false), 60_000);
  await engine.close();
  await models.close();
});
afterAll(() => h?.close());

describe("reading", () => {
  it("changes nothing in the data folder, not a byte", async () => {
    const before = await snapshot();
    expect(before.length).toBeGreaterThan(30);
    const { runId } = ran;
    const commands = [
      ["list"],
      ["show", "rex"],
      ["grant", "rex"],
      ["runs", "rex"],
      ["runs", "scout"],
      ["log", runId],
      ["jobs", "rex"],
      ["jobs", "scout"],
      ["groups"],
      ["groups", "show", "release"],
      ["groups", "show", group.id],
    ];
    for (const argv of commands) {
      await good(...argv);
      JSON.parse(await good(...argv, "--json"));
    }
    for (const command of ["runs", "log", "jobs", "groups", "send", "grant", "chat"]) {
      await good(command, "--help");
    }
    // Nor what is refused, or asks and is told no.
    for (const argv of [
      ["log", "r-000000000000"],
      ["log", "../../etc"],
      ["runs", "nobody"],
      ["jobs", "rex", "pause", "nothing"],
      ["jobs", "rex", "rm", "Weekly"],
      ["groups", "show", "nothing"],
      ["groups", "rm", "release"],
      ["groups", "edit", "release"],
      ["edit", "rex", "--disk", "lots"],
    ]) {
      expect((await dawgs(...argv)).code, argv.join(" ")).toBe(EXIT.usage);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("makes no data folder where there is none", async () => {
    const empty = { ...h, env: { ...h.env, DAWG_HOME: path.join(h.root, "none") } };
    for (const argv of [["list"], ["groups"], ["runs", "rex"], ["log", ran.runId]]) {
      await runInProcess(empty, ["dawgs", ...argv]);
    }
    expect((await runInProcess(empty, ["dawgs", "groups"])).stdout).toBe(`${DESK.noGroups}\n`);
    await expect(lstat(empty.env.DAWG_HOME)).rejects.toThrow("ENOENT");
  });
});

describe("runs and log", () => {
  it("list what a dawg did, newest first, with how each ended", async () => {
    const lines = (await good("runs", "@rex")).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^r-[0-9a-z]{12} {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}waiting in the inbox/,
    );
    expect(lines[0]).toContain("sent from elsewhere: Later.");
    expect(lines[1]).toContain(`${ran.runId}  `);
    expect(lines[1]).toContain("  finished  sent from elsewhere: Write this down:");
    const { runs } = await json<{ runs: DawgRunInfo[] }>("runs", "rex");
    expect(runs.map(({ runId, status }) => [runId === ran.runId, status])).toEqual([
      [false, "queued"],
      [true, "ended"],
    ]);
    expect(await good("runs", "scout")).toBe("Scout has done nothing with nobody watching yet.\n");
  });

  it("print a run's report first, then its transcript, all of it as text", async () => {
    const log = await good("log", ran.runId);
    const at = (part: string) => {
      const index = log.indexOf(part);
      expect(index, `${part}\n${log}`).toBeGreaterThan(-1);
      return index;
    };
    expect(log.startsWith(`Rex (@rex), run ${ran.runId}\n`)).toBe(true);
    // Where the sandbox cannot run, as on a Linux CI runner, a dawg's file tools refuse: the calls
    // are there with what they said, and no file.
    const wrote = ran.report?.files?.changed.includes("notes.md") === true;
    const said = wrote ? "gave" : "failed";
    const order = [
      "Outcome: finished",
      ...(wrote ? ["Files changed in its home:\n  notes.md"] : []),
      "It was asked:",
      "Its last message:\n  I wrote it down.",
      "\nTranscript:\n",
      "\nThe message, ",
      "\nCalls Write, ",
      `\nWrite ${said}, `,
      "\nCalls Read, ",
      `\nRead ${said}, `,
      "\nRex, ",
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Written out, and under the line that says whose it is: none of it stands at the left edge.
    expect(log).toContain("\\u{1b}[2J\\u{1b}[31mred \\u{202e}evil\\u{202c} zero\\u{200b}width");
    expect(log).not.toMatch(/^You, 2026/m);
    const whole = await json<{ transcript: { kind: string; text: string }[]; run: DawgRunInfo }>(
      "log",
      ran.runId,
    );
    expect(whole.run.runId).toBe(ran.runId);
    const kinds = whole.transcript.map(({ kind }) => kind).filter((kind) => kind !== "note");
    expect(kinds).toEqual(["prompt", "call", "result", "call", "result", "reply"]);
    expect(whole.transcript.at(-1)?.text).toContain(NASTY);
  });

  it("say where a run is that has not ended, and whose transcript is gone or not its own", async () => {
    const [waiting] = await desk.runs(ids.rex);
    const log = await good("log", waiting?.runId ?? "");
    expect(log).toContain("Now: waiting in the inbox");
    expect(log).toContain(DESK.noTranscriptYet);
    // The runs folder is no protected path: a file that is not that run's session is not shown.
    const file = path.join(h.dawgHome, "dawgs", ids.rex, "runs", `${ran.sessionId}.jsonl`);
    const kept = await readFile(file, "utf8");
    try {
      await writeFile(file, kept.replaceAll(ids.rex, ids.scout));
      expect(await good("log", ran.runId)).toContain(DESK.unreadTranscript);
    } finally {
      await writeFile(file, kept);
    }
  });
});

describe("jobs", () => {
  const listed = async () => (await json<{ jobs: DawgJob[] }>("jobs", "rex")).jobs;
  const inbox = async () =>
    (await desk.inbox.waiting(ids.rex)).filter(({ run }) => run.cause === "job");

  it("are listed, paused, resumed, run now and deleted", async () => {
    const [morning] = await listed();
    if (morning === undefined) throw new Error("no job");
    const list = await good("jobs", "rex");
    expect(list).toContain(`${morning.id}  Morning check, ${morning.schedule}, next at `);
    expect(list).toContain(", default mode");
    expect(list).toContain("Does: Check the dependencies. \\u{1b}[2J");
    expect(list).toContain("Has not run yet");

    // Run now: one run in the inbox, the same one while it waits, and when it starts.
    const first = await good("jobs", "rex", "run", morning.id);
    expect(first).toContain("Left a run of Morning check, as r-");
    expect(first).toContain("It starts while Dawg Code is open, even with no window.");
    expect(await inbox()).toHaveLength(1);
    const { run } = await json<{ run: DawgRunInfo }>("jobs", "rex", "run", "morning check");
    expect((await inbox()).map(({ id }) => id)).toEqual([run.runId]);
    // With a dawg-code open that runs the dawgs' work, and with its dawg paused.
    const lock = path.join(h.dawgHome, "dawgs", "host.lock");
    const since = new Date().toISOString();
    const held = { pid: process.ppid, hostname: hostname(), since, token: "b".repeat(24) };
    await writeFile(lock, JSON.stringify(held));
    expect(await good("jobs", "rex", "run", morning.id)).toContain("as soon as Rex is free");
    // On battery, with "Pause on battery" on, it waits for the Mac to be plugged in.
    const app = path.join(h.dawgHome, "settings.json");
    const kept = await readFile(app, "utf8");
    await writeFile(app, "{}");
    const onBattery = startInProcess(h, [], "", (io) =>
      runDawgsJobs(["rex", "run", morning.id], io, { onBattery: async () => true }),
    );
    expect(await onBattery.done).toBe(EXIT.ok);
    expect(onBattery.stdout()).toContain("it starts once the Mac is plugged in");
    await writeFile(app, kept);
    await rm(lock);
    await desk.store.update(ids.rex, { paused: true });
    expect(await good("jobs", "rex", "run", morning.id)).toContain("once you resume it");
    await desk.store.update(ids.rex, { paused: false });

    // Paused: its run leaves the inbox, stopped before it started, and it fires no more.
    expect(await good("jobs", "rex", "pause", morning.id)).toBe("Paused Morning check.\n");
    expect(await inbox()).toEqual([]);
    expect(await desk.runEnded(ids.rex, run.runId)).toMatchObject({
      report: { outcome: "stopped", why: "The person stopped it before it started." },
    });
    expect((await listed())[0]?.paused).toBe(true);
    expect(await good("jobs", "rex")).toContain(", paused, default mode");
    expect(await good("jobs", "rex", "resume", morning.id)).toContain("It runs next at ");
    expect((await listed())[0]?.paused).toBe(false);

    // Deleted: only at a yes, or --yes.
    expect((await dawgs("jobs", "rex", "rm", "Weekly")).stderr).toContain("Add --yes");
    expect(await listed()).toHaveLength(2);
    expect(await good("jobs", "rex", "rm", "Weekly", "-y")).toBe("Deleted Weekly.\n");
    expect((await listed()).map(({ name }) => name)).toEqual(["Morning check"]);
    for (const argv of [["jobs"], ["jobs", "rex", "edit", "x"], ["jobs", "rex", "pause"]]) {
      expect((await dawgs(...argv)).code).toBe(EXIT.usage);
    }
  });

  it("that start on an event say what, whole, and who watches (milestone 18)", async () => {
    const list = await good("jobs", "scout");
    // The app's words for what starts each.
    expect(list).toMatch(
      /^[0-9a-f]{8} {2}New notes, when something changes in ~\/notes, default mode$/m,
    );
    expect(list).toMatch(
      /^[0-9a-f]{8} {2}Builds, when a line comes from a command, default mode$/m,
    );
    expect(list).toMatch(
      /^[0-9a-f]{8} {2}Checks, when the checks change on me\/tally #12, default mode$/m,
    );
    expect(list).toContain(`    The folder it watches: ${await realpath(`${h.home}/notes`)}\n`);
    // Every line of a command, under its own line: none passes for another job's.
    expect(list).toContain(
      "    The command it keeps running:\n      tail -F build.log |\n        grep FAIL\n",
    );
    expect(list).toContain(
      "    The pull request it looks at: github.com/me/tally, pull request 12\n",
    );
    expect(list).toContain("    It is watched while Dawg Code is open, even with no window.\n");
    expect(list).toContain("    Has not started by itself yet\n");
    expect(list).not.toContain("next at");

    const { jobs } = await json<{ jobs: DawgJob[] }>("jobs", "scout");
    expect(jobs.map(({ schedule, cron, nextAt }) => [schedule, cron, nextAt])).toEqual([
      ["when something changes in ~/notes", "", 0],
      ["when a line comes from a command", "", 0],
      ["when the checks change on me/tally #12", "", 0],
    ]);
    expect(jobs.map(({ trigger }) => trigger?.event.kind)).toEqual([
      "folder",
      "command",
      "pull-request",
    ]);
    expect(jobs[1]?.trigger).toMatchObject({
      event: { kind: "command", command: "tail -F build.log |\n  grep FAIL" },
      watching: false,
      why: "It is watched while Dawg Code is open, even with no window.",
      lastFiredAt: null,
    });

    // With somebody who does the dawgs' work, on battery, and with Scout paused.
    const lock = path.join(h.dawgHome, "dawgs", "host.lock");
    const since = new Date().toISOString();
    const held = { pid: process.ppid, hostname: hostname(), since, token: "c".repeat(24) };
    await writeFile(lock, JSON.stringify({ ...held, by: "app" }));
    expect(await good("jobs", "scout")).toContain(
      "It is watched by Dawg Code, which runs the dawgs' work now.",
    );
    const app = path.join(h.dawgHome, "settings.json");
    const kept = await readFile(app, "utf8");
    await writeFile(app, "{}");
    const onBattery = startInProcess(h, [], "", (io) =>
      runDawgsJobs(["scout"], io, { onBattery: async () => true }),
    );
    expect(await onBattery.done).toBe(EXIT.ok);
    expect(onBattery.stdout()).toContain("it is watched once the Mac is plugged in");
    await writeFile(app, kept);
    await rm(lock);
    await desk.store.update(ids.scout, { paused: true });
    expect(await good("jobs", "scout")).toContain("it is watched once you resume it");
    await desk.store.update(ids.scout, { paused: false });
  });

  it("that start on an event are paused, resumed, run now and deleted as the others", async () => {
    const jobs = async () => (await json<{ jobs: DawgJob[] }>("jobs", "scout")).jobs;
    const waiting = () => desk.inbox.waiting(ids.scout);
    const left = await good("jobs", "scout", "run", "builds");
    expect(left).toContain("Left a run of Builds, as r-");
    const [message] = await waiting();
    // As the app leaves it: told that nothing happened this time.
    expect(message).toMatchObject({
      run: {
        cause: "trigger",
        job: { name: "Builds", schedule: "when a line comes from a command" },
      },
      happened: null,
    });
    const { run } = await json<{ run: DawgRunInfo }>("jobs", "scout", "run", "Builds");
    expect(run.runId).toBe(message?.id);

    expect(await good("jobs", "scout", "pause", "Builds")).toBe("Paused Builds.\n");
    expect(await waiting()).toEqual([]);
    expect((await jobs()).map(({ paused }) => paused)).toEqual([false, true, false]);
    expect(await good("jobs", "scout")).toMatch(
      /Builds, when a line comes from a command, paused, default mode$/m,
    );
    expect(await good("jobs", "scout", "resume", "Builds")).toBe(
      "Resumed Builds. It is watched while Dawg Code is open, even with no window.\n",
    );
    expect((await jobs())[1]?.paused).toBe(false);

    expect((await dawgs("jobs", "scout", "rm", "Builds")).stderr).toContain("Add --yes");
    expect(await good("jobs", "scout", "rm", "Builds", "-y")).toBe("Deleted Builds.\n");
    expect((await jobs()).map(({ name }) => name)).toEqual(["New notes", "Checks"]);
    // The jobs at a time are as they were.
    expect(await listed()).toHaveLength(1);
  });

  it("say when a run could not be taken out, since another Dawg Code is at work there", async () => {
    const [morning] = await listed();
    await good("jobs", "rex", "run", morning?.id ?? "");
    const hold = await desk.inbox.hold(ids.rex);
    const paused = await dawgs("jobs", "rex", "pause", morning?.id ?? "");
    expect(paused.code).toBe(EXIT.ok);
    expect(paused.stderr).toContain("it runs once more");
    await hold?.release();
  });

  it("are not shown as none when their file cannot be read", async () => {
    const file = path.join(h.dawgHome, "dawgs", ids.biscuit, "jobs.json");
    await writeFile(file, "{ broken");
    const out = await dawgs("jobs", "biscuit");
    expect(out).toMatchObject({ code: EXIT.error, stdout: "" });
    expect(out.stderr).toContain("it is not valid JSON");
    expect((await dawgs("jobs", "biscuit", "rm", "x", "--yes")).code).toBe(EXIT.error);
    expect(await readFile(file, "utf8")).toBe("{ broken");
    await rm(file);
  });
});

describe("group chats", () => {
  const listed = async () => (await json<{ groups: DawgGroup[] }>("groups")).groups;

  it("are listed and shown, each message under its member's name", async () => {
    expect(await good("groups")).toBe(
      `${group.id}  Release (@rex leads, @scout, @biscuit), resting\n`,
    );
    const shown = await good("groups", "show", "RELEASE");
    expect(
      shown.startsWith(`Release (${group.id})\nMembers: Rex (@rex, the lead), Scout (@scout), `),
    ).toBe(true);
    expect(shown).toContain("When nobody is named: the lead answers\nPauses after: 3 rounds");
    const headings = shown.split("\n").filter((line) => /^\S.*, \d{4}-.*:$/.test(line));
    expect(headings.map((line) => line.split(", ")[0])).toEqual([
      "You",
      "Rex (@rex)",
      "Scout (@scout)",
      "Rex (@rex)",
    ]);
    expect(shown).toContain("  Are we ready?\n  \\u{1b}[2J");
    expect(shown).toContain("  The tests pass. \\u{1b}[2J");
    const { messages } = await json<{ messages: { from: unknown; text: string }[] }>(
      ...["groups", "show", group.id],
    );
    expect(messages).toHaveLength(4);
    expect(messages[0]).toMatchObject({ from: null, text: `Are we ready?\n${NASTY}` });
  });

  it("are made, changed and deleted, with what its members kept of it", async () => {
    const made = await good(
      ...["groups", "new", "Night shift", "--members", "scout,@biscuit", "--rounds", "2"],
      ...["--lead", "biscuit", "--answers", "everyone"],
    );
    const id = /g-[0-9a-z]{8}/.exec(made)?.[0] ?? "";
    expect(made).toBe(`Made Night shift. To see it: dawg dawgs groups show ${id}\n`);
    const of = async () => (await listed()).find((one) => one.id === id);
    expect(await of()).toMatchObject({
      name: "Night shift",
      members: [ids.scout, ids.biscuit],
      lead: ids.biscuit,
      answers: "everyone",
      limits: { rounds: 2, turns: 8 },
    });
    await good("groups", "edit", id, "--name", "Day shift", "--turns", "5", "--answers", "lead");
    await good("groups", "edit", "day shift", "--add", "rex", "--remove", "biscuit");
    expect(await of()).toMatchObject({
      name: "Day shift",
      members: [ids.scout, ids.rex],
      lead: ids.scout,
      answers: "lead",
      limits: { rounds: 2, turns: 5 },
    });
    expect((await dawgs("groups", "new", "Two", "--members", "rex")).stderr).toContain(
      "at least 2",
    );
    for (const more of [
      ["--remove", "rex"],
      ["--add", "rex"],
      ["--remove", "biscuit"],
      ["--members", "rex,scout", "--add", "biscuit"],
      ["--lead", "biscuit"],
      ["--rounds", "0"],
      ["--answers", "nobody"],
    ]) {
      expect((await dawgs("groups", "edit", id, ...more)).code, more.join(" ")).toBe(EXIT.usage);
    }
    expect((await dawgs("groups", "rm", id)).stderr).toContain("Add --yes");
    expect(await good("groups", "rm", id, "--yes")).toContain(`Deleted Day shift (${id}).`);
    expect(await of()).toBeUndefined();

    // A member taken out, and a group chat deleted, take their members' sessions with them.
    const sessions = async (dawgId: string) =>
      (await readdir(path.join(h.dawgHome, "dawgs", dawgId, "chats"))).filter((name) =>
        name.endsWith(".jsonl"),
      ).length;
    expect([await sessions(ids.rex), await sessions(ids.scout)]).toEqual([1, 1]);
    await good("groups", "edit", "release", "--remove", "scout");
    expect([await sessions(ids.rex), await sessions(ids.scout)]).toEqual([1, 0]);
    // What Scout said stays, under its name.
    expect(await good("groups", "show", "release")).toContain("\nScout (@scout), ");

    // Open in another dawg-code: its members and its lead stay, and it is not deleted.
    const chat = path.join(h.dawgHome, "dawgs", "groups", group.id, "chat");
    const lock = path.join(chat, `${group.sessionId}.lock`);
    const since = new Date().toISOString();
    const held = { pid: process.ppid, hostname: hostname(), since, token: "c".repeat(24) };
    await writeFile(lock, JSON.stringify(held));
    for (const argv of [
      ["edit", "release", "--add", "scout"],
      ["rm", "release", "-y"],
    ]) {
      const out = await dawgs("groups", ...argv);
      expect(out.code, out.stderr).toBe(EXIT.error);
      expect(out.stderr).toContain("Release is open in another Dawg Code");
    }
    await good("groups", "edit", "release", "--rounds", "4");
    await rm(lock);
    await good("groups", "rm", "release", "-y");
    expect(await listed()).toEqual([]);
    expect(await sessions(ids.rex)).toBe(0);
  });
});

describe("a dawg's pause", () => {
  it("is put on and taken off", async () => {
    expect(await good("pause", "@biscuit")).toContain("Paused Biscuit: nothing starts by itself");
    expect((await desk.store.get(ids.biscuit)).record.paused).toBe(true);
    expect(await good("list")).toContain("@biscuit  Biscuit, Researcher, paused");
    expect(await good("send", "biscuit", "Later.")).toContain("it runs once you resume it");
    const { dawg } = await json<{ dawg: { paused: boolean } }>("resume", "biscuit");
    expect(dawg.paused).toBe(false);
    expect((await desk.store.get(ids.biscuit)).record.paused).toBe(false);
  });
});

describe("a dawg's own limits", () => {
  it("are set with edit, shown, and put back to the default", async () => {
    const changed = await good(
      ...["edit", "scout", "--run-minutes", "45", "--run-tokens", "500000", "--day-minutes", "60"],
      ...["--day-runs", "6", "--disk", "1.5GB"],
    );
    expect(changed).toContain("Limits on a run: 45 minutes (its own), 500,000 tokens (its own)");
    const { budgets } = (await desk.store.get(ids.scout)).record;
    expect(budgets).toEqual({
      minutesPerRun: 45,
      tokensPerRun: 500_000,
      minutesPerDay: 60,
      runsPerDay: 6,
      homeBytes: 1.5 * 1024 ** 3,
    });
    expect(await good("show", "scout")).toContain("Room in its home: 1.5 GB (its own)");
    await good("edit", "scout", "--day-runs", "default", "--disk", "Default");
    const after = await json<{ budgets: Record<string, number> }>("show", "scout");
    expect(Object.keys(after.budgets).sort()).toEqual([
      "minutesPerDay",
      "minutesPerRun",
      "tokensPerRun",
    ]);
    expect(await good("show", "scout")).toContain("60 minutes (its own), 48 runs\n");
    for (const [option, value] of [
      ["--run-minutes", "0"],
      ["--run-minutes", "1.5"],
      ["--day-minutes", "1441"],
      ["--day-runs", "many"],
      ["--disk", "12"],
      ["--disk", "0GB"],
    ] as const) {
      const out = await dawgs("edit", "scout", option, value);
      expect(out.code, `${option} ${value}`).toBe(EXIT.usage);
      expect(out.stderr).toContain(`${option} takes a`);
    }
    expect((await dawgs("new", "Pat", "--run-minutes", "5")).code).toBe(EXIT.usage);
  });
});

it("says what a dawg is doing in list, as far as its files tell", async () => {
  expect(await good("list")).toContain("@rex  Rex, Researcher, ");
  await desk.reads.mark(
    ids.rex,
    (await desk.runs(ids.rex)).map(({ runId }) => runId),
  );
  expect(await good("list")).toContain("@rex  Rex, Researcher, resting");
});

it("calls a dawg neither of the two things, in the help and in all that was printed", () => {
  const all = [...printed, JOBS_HELP, GROUPS_HELP, RUNS_HELP].join("\n");
  expect(all.length).toBeGreaterThan(5000);
  // A path and a JSON key of `-p`'s apart, none of which is printed here.
  expect(all.match(FORBIDDEN)).toBeNull();
});
