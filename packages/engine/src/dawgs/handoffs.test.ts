/**
 * Phase 6, milestone 6: handoffs that wait, whole, against the scripted model. A dawg hands work to
 * two teammates and brings back both answers; each run is the teammate's own, and nothing of the
 * sender's is lent.
 */
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest, SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import {
  type Body,
  type ChatHarness,
  MAIN,
  say,
  startChats,
  systemOf,
} from "./__fixtures__/chats.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** The requests whose system message is this dawg's. */
function bodiesOf(handle: string): Body[] {
  return h.mock.chatRequests
    .map((r) => r.body as unknown as Body)
    .filter(
      (body) => systemOf(body).includes(`(@${handle})`) && systemOf(body).includes(`You are `),
    )
    .filter((body) => new RegExp(`You are [^\\n]+ \\(@${handle}\\)`).test(systemOf(body)));
}

function handoffs(sessionId: string): SubagentInfo[] {
  const latest = new Map<string, SubagentInfo>();
  for (const event of h.ofType(sessionId, "subagent.updated")) {
    const info = (event.payload as unknown as { agent: SubagentInfo }).agent;
    if (info.dawg !== undefined) latest.set(info.agentId, info);
  }
  // In the order the calls were made.
  const number = (info: SubagentInfo) => Number(info.agentId.replace("handoff-", ""));
  return [...latest.values()].sort((a, b) => number(a) - number(b));
}

function resultOf(sessionId: string, callId: string): string {
  const finished = h
    .ofType(sessionId, "tool.finished")
    .find((e) => (e.payload as { toolCallId?: string }).toolCallId === callId);
  const content = (finished?.payload as { content?: { text?: string }[] } | undefined)?.content;
  return (content ?? []).map((part) => part.text ?? "").join("\n");
}

async function team() {
  const rex = await h.make({ name: "Rex", role: "Lead", description: "Splits the work." });
  const scout = await h.make({ name: "Scout", role: "Researcher", description: "Finds things." });
  const biscuit = await h.make({ name: "Biscuit", role: "Writer", description: "Writes things." });
  await h.engine.dawgs.store.setInstructions(rex, "Rex's own rule: always sign as R.");
  await h.engine.dawgs.store.setInstructions(scout, "Scout's own rule: cite every source.");
  await h.engine.dawgs.store.setInstructions(biscuit, "Biscuit's own rule: past tense only.");
  return { rex, scout, biscuit };
}

async function grant(from: string, ...to: string[]) {
  await h.engine.dawgs.store.confine(from, (record) => ({
    grants: { ...record.grants, dawgs: to },
  }));
}

/** Changes a field of a dawg's record that no method of the store's changes, as a person might. */
async function setRecord(id: string, change: Record<string, unknown>) {
  const file = h.of(id, "dawg.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...record, ...change }, null, 2));
}

/** A permission request raised in a session, as it was raised. */
async function asked(sessionId: string, skip = 0): Promise<PermissionRequest> {
  const raised = (e: LoggedEvent) =>
    e.event === "permission.requested" && e.payload.sessionId === sessionId;
  const event = await h.waitFor((e) => raised(e) && h.events.filter(raised).indexOf(e) === skip);
  return (event.payload as unknown as { request: PermissionRequest }).request;
}

/** A lane of scripted replies for one dawg's sessions, by its handle. */
function lane(name: string, handle: string, ...replies: Parameters<typeof h.mock.addReplies>) {
  h.mock.addLane(name, { match: { system: `(@${handle}). Your role` }, replies });
}

describe("a handoff that waits", () => {
  it("brings back two teammates' answers, each from a run of the teammate's own", async () => {
    h = await startChats();
    const { rex, scout, biscuit } = await team();
    await grant(rex, scout, biscuit);
    await h.engine.dawgs.store.update(biscuit, { mode: "acceptEdits" });
    lane(
      "scout",
      "scout",
      toolCall("Write", { file_path: "found.md", content: "Nine changes.\n" }),
      text("Nine changes people will notice."),
    );
    lane("biscuit", "biscuit", text("One page, in the past tense."));
    h.mock.addReplies(
      {
        toolCalls: [
          {
            id: "send-scout",
            name: "DawgSend",
            arguments: { to: "@scout", message: "Find every change." },
          },
          {
            id: "send-biscuit",
            name: "DawgSend",
            arguments: { to: "biscuit", message: "Write the notes." },
          },
        ],
      },
      text("Both are back."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    const outcome = await chat.run(say("Get the notes ready."));
    expect(outcome.finalText).toBe("Both are back.");

    // The answers are the call's results, labelled as a teammate's words.
    const fromScout = resultOf(chat.id, "send-scout");
    expect(fromScout).toContain("Scout (@scout) answered:");
    expect(fromScout).toContain("Nine changes people will notice.");
    expect(fromScout).toContain("not the person's");
    expect(resultOf(chat.id, "send-biscuit")).toContain("One page, in the past tense.");

    // Each is listed in Rex's chat as a handoff, with its run.
    const listed = handoffs(chat.id);
    expect(listed.map((info) => [info.dawg?.name, info.status])).toEqual([
      ["Scout", "completed"],
      ["Biscuit", "completed"],
    ]);
    expect(listed[0]?.dawg).toMatchObject({ id: scout, from: { id: rex, name: "Rex" } });
    expect(listed[0]?.result).toBe("Nine changes people will notice.");

    // The runs are the teammates' own: in their folders, with their instructions and modes.
    const [scoutRun, biscuitRun] = listed.map((info) => info.sessionId);
    expect(await readdir(h.of(scout, "runs"))).toContain(`${scoutRun}.jsonl`);
    expect(await readdir(h.of(biscuit, "runs"))).toContain(`${biscuitRun}.jsonl`);
    const meta = JSON.parse(
      (await readFile(h.of(scout, "runs", `${scoutRun}.jsonl`), "utf8")).split("\n")[0] ?? "",
    );
    expect(meta.dawg).toEqual({ id: scout, kind: "run" });
    const [toScout] = bodiesOf("scout");
    expect(systemOf(toScout)).toContain("Scout's own rule: cite every source.");
    expect(systemOf(toScout)).not.toContain("Rex's own rule");
    expect(systemOf(toScout)).toContain(h.of(scout, "home"));
    expect(systemOf(toScout)).not.toContain(h.of(rex, "home"));
    expect(systemOf(bodiesOf("biscuit")[0])).toContain("Biscuit's own rule: past tense only.");
    // What Scout wrote is in its home, not Rex's.
    expect(await readFile(h.of(scout, "home", "found.md"), "utf8")).toBe("Nine changes.\n");
    expect(await readdir(h.of(rex, "home"))).not.toContain("found.md");
    // Each run has its dawg's mode, whatever Rex's is.
    const firstState = async (id: string, run: string) =>
      (await readFile(h.of(id, "runs", `${run}.jsonl`), "utf8"))
        .split("\n")
        .map((line) => (line === "" ? {} : JSON.parse(line)))
        .find((record) => record.type === "state");
    expect((await firstState(biscuit, biscuitRun as string))?.changes?.mode).toBe("acceptEdits");
    expect((await firstState(scout, scoutRun as string))?.changes?.mode).toBe("default");

    // The run's turn says who sent it, and its message is not the person's.
    const started = h.ofType(scoutRun as string, "turn.started")[0] as LoggedEvent;
    expect(started.payload.dawgRun).toEqual({
      cause: "handoff",
      from: { id: rex, name: "Rex", sessionId: chat.id },
    });
    const told = JSON.stringify(toScout?.messages);
    expect(told).toContain("The next message is from Rex (@rex), another dawg on your team");
    expect(told).toContain("Find every change.");
    // Rex's prompt names its teammates, and that it may hand them work.
    const toRex = bodiesOf("rex")[0];
    expect(systemOf(toRex)).toContain("# Your teammates");
    expect(systemOf(toRex)).toContain(
      "- @scout: Scout, Researcher. Finds things. You may hand it work.",
    );
  });
});

describe("who may hand work to whom", () => {
  it("is asked of the person at the first handoff, and no rule or mode answers it", async () => {
    h = await startChats([], { engine: { capabilities: { permissionPrompts: true } } });
    const { rex, scout } = await team();
    // Every allow there is, and the loosest mode a dawg has: none of it counts here.
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    const settings = { permissions: { allow: ["DawgSend", "DawgSend(*)", "DawgList"] } };
    await writeFile(path.join(h.home, ".dawg", "settings.json"), JSON.stringify(settings));
    await h.engine.dawgs.store.confine(rex, (record) => ({
      rules: { ...record.rules, allow: ["DawgSend", "DawgSend(*)"] },
    }));
    await h.engine.dawgs.store.update(rex, { mode: "acceptEdits" });
    lane("scout", "scout", text("Found it."), text("Found it again."));
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Find the date." }),
      text("Scout found it."),
      toolCall("DawgSend", { to: "scout", message: "Find it again." }),
      text("Again."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.prompt(say("When is the launch?"));
    const card = await asked(chat.id);
    expect(card.dawgGrant).toEqual({
      from: { id: rex, name: "Rex" },
      to: { id: scout, name: "Scout" },
      message: "Find the date.",
    });
    expect(card.title).toBe("Let Rex hand work to Scout?");
    expect(card.onceOnly).toBeUndefined();
    expect(card.suggestions).toEqual([]);
    // Nothing was handed over while the person had not answered.
    expect(handoffs(chat.id)).toEqual([]);
    const before = await readFile(path.join(h.home, ".dawg", "settings.json"), "utf8");
    chat.respondPermission(card.requestId, {
      behavior: "allow",
      scope: "always",
      rules: ["Bash(*)"],
    });
    expect((await chat.waitForIdle())?.finalText).toBe("Scout found it.");

    // "Always" is the grant, in Rex's record, and nowhere else: no rule, no settings file.
    const rexNow = (await h.engine.dawgs.store.get(rex)).record;
    expect(rexNow.grants.dawgs).toEqual([scout]);
    expect(rexNow.rules.allow).toEqual(["DawgSend", "DawgSend(*)"]);
    expect((await h.engine.dawgs.store.get(scout)).record.grants.dawgs).toEqual([]);
    expect(await readFile(path.join(h.home, ".dawg", "settings.json"), "utf8")).toBe(before);
    expect(await h.filesNaming("settings.local.json")).toEqual([]);

    // From then on Rex hands Scout work without asking.
    await chat.run(say("Ask again."));
    expect(h.ofType(chat.id, "permission.requested")).toHaveLength(1);
    expect(handoffs(chat.id).map((info) => info.status)).toEqual(["completed", "completed"]);
  });

  it("is never answered by a mode that asks nobody, and once is once", async () => {
    h = await startChats([], { engine: { capabilities: { permissionPrompts: true } } });
    const { rex, scout } = await team();
    await h.engine.dawgs.store.update(rex, { mode: "dontAsk" });
    lane("scout", "scout", text("Done."));
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Do it." }),
      text("Handed over."),
      toolCall("DawgSend", { to: "scout", message: "Do it again." }),
      text("Refused."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.prompt(say("Go."));
    const card = await asked(chat.id);
    chat.respondPermission(card.requestId, { behavior: "allow", scope: "once" });
    expect((await chat.waitForIdle())?.finalText).toBe("Handed over.");
    expect((await h.engine.dawgs.store.get(rex)).record.grants.dawgs).toEqual([]);
    // Once was once: the next handoff asks again, and a no is the sender's to read.
    await chat.prompt(say("Again."));
    const again = await asked(chat.id, 1);
    chat.respondPermission(again.requestId, { behavior: "deny", message: "Not now." });
    await chat.waitForIdle();
    const refused = h
      .ofType(chat.id, "tool.finished")
      .map((e) => JSON.stringify(e.payload))
      .at(-1);
    expect(refused).toContain("The person did not let you hand this to Scout. They said: Not now.");
    expect(handoffs(chat.id)).toHaveLength(1);
  });

  it("is refused when nobody can answer, and nothing starts", async () => {
    h = await startChats();
    const { rex, scout } = await team();
    h.mock.addReplies(toolCall("DawgSend", { to: "scout", message: "Do it." }), text("No."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const result = JSON.stringify(h.ofType(chat.id, "tool.finished")[0]?.payload);
    expect(result).toContain("nobody is here to allow it");
    expect(handoffs(chat.id)).toEqual([]);
    expect(await readdir(h.of(scout)).catch(() => [])).not.toContain("runs");
  });
});

describe("the limits of a chain", () => {
  it("lets no run started by a handoff hand off again, unless the person raised the hops", async () => {
    h = await startChats();
    const { rex, scout, biscuit } = await team();
    await grant(rex, scout);
    await grant(scout, biscuit);
    lane(
      "scout",
      "scout",
      toolCall("DawgSend", { to: "biscuit", message: "Write it up." }),
      text("I could not hand it on."),
      toolCall("DawgSend", { to: "biscuit", message: "Write it up." }),
      text("Biscuit wrote it."),
    );
    lane("biscuit", "biscuit", text("Written."));
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Find it and have it written." }),
      text("Done."),
      toolCall("DawgSend", { to: "scout", message: "Again, with Biscuit." }),
      text("Done again."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const [scoutRun] = handoffs(chat.id).map((info) => info.sessionId);
    const refusal = JSON.stringify(h.ofType(scoutRun as string, "tool.finished")[0]?.payload);
    expect(refusal).toContain("you cannot hand work on to Biscuit: a handoff goes one step");
    expect(await readdir(h.of(biscuit)).catch(() => [])).not.toContain("runs");
    expect(handoffs(scoutRun as string)).toEqual([]);

    // Two hops, as the person may allow in the Dawgs settings.
    await h.engine.dawgs.store.setSettings({ hopsPerChain: 2 });
    await chat.run(say("Again."));
    const second = handoffs(chat.id)[1]?.sessionId as string;
    const [toBiscuit] = handoffs(second);
    expect(toBiscuit).toMatchObject({
      status: "completed",
      result: "Written.",
      dawg: { id: biscuit, from: { id: scout, name: "Scout" } },
    });
    // Its run's turn says who sent it: Scout, in Scout's run.
    const started = h.ofType(toBiscuit?.sessionId as string, "turn.started")[0];
    expect(started?.payload.dawgRun).toMatchObject({ from: { id: scout, sessionId: second } });
  });

  it("hands no dawg work twice in one chain, nor back to whoever started it", async () => {
    h = await startChats();
    const { rex, scout } = await team();
    await grant(rex, scout);
    await grant(scout, rex);
    await h.engine.dawgs.store.setSettings({ hopsPerChain: 4 });
    lane(
      "scout",
      "scout",
      toolCall("DawgSend", { to: "rex", message: "Back to you." }),
      text("Done."),
    );
    h.mock.addReplies(
      {
        toolCalls: [
          { id: "one", name: "DawgSend", arguments: { to: "scout", message: "Part one." } },
          { id: "two", name: "DawgSend", arguments: { to: "scout", message: "Part two." } },
        ],
      },
      text("Done."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    expect(resultOf(chat.id, "two")).toContain("Scout is already working on this request");
    const [only] = handoffs(chat.id);
    expect(handoffs(chat.id)).toHaveLength(1);
    const back = JSON.stringify(h.ofType(only?.sessionId as string, "tool.finished")[0]?.payload);
    expect(back).toContain("Rex is already working on this request");
  });

  it("stops at eight handoffs in one chain", async () => {
    h = await startChats();
    const rex = await h.make({ name: "Rex", role: "Lead", description: "Splits the work." });
    const names = ["Ace", "Bo", "Cy", "Di", "Ed", "Flo", "Gus", "Hal", "Ivy"];
    for (const name of names) {
      await h.make({ name, role: "Helper", description: "Helps." });
      lane(name, name.toLowerCase(), text(`${name} did it.`));
    }
    await h.engine.dawgs.store.confine(rex, (record) => ({
      grants: { ...record.grants, dawgs: "all" },
    }));
    h.mock.addReplies(
      {
        toolCalls: names.map((name) => ({
          id: `to-${name}`,
          name: "DawgSend",
          arguments: { to: name.toLowerCase(), message: "Help." },
        })),
      },
      text("Done."),
    );
    // The last one's lane is left over: it is never handed work.
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Everyone help."));
    const done = handoffs(chat.id).filter((info) => info.status === "completed");
    expect(done).toHaveLength(8);
    expect(resultOf(chat.id, "to-Ivy")).toContain("8 handoffs have been made for this request");
    expect(h.mock.pending()).toMatchObject({ Ivy: 1 });

    // A dawg's own budget, where the person set one, is its limit.
    await setRecord(rex, { budgets: { handoffsPerChain: 1 } });
    h.mock.addReplies(
      {
        toolCalls: [
          { id: "a", name: "DawgSend", arguments: { to: "ace", message: "Again." } },
          { id: "b", name: "DawgSend", arguments: { to: "bo", message: "Again." } },
        ],
      },
      text("Done."),
    );
    lane("ace2", "ace", text("Ace again."));
    await chat.run(say("Again."));
    expect(resultOf(chat.id, "b")).toContain("1 handoffs have been made");
  });

  it("is refused by a paused teammate, in words the sender gets back", async () => {
    h = await startChats();
    const { rex, scout } = await team();
    await grant(rex, scout);
    await h.engine.dawgs.store.update(scout, { paused: true });
    h.mock.addReplies(toolCall("DawgSend", { to: "scout", message: "Do it." }), text("Paused."));
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    expect(JSON.stringify(h.ofType(chat.id, "tool.finished")[0]?.payload)).toContain(
      "Scout is paused, so it takes no work now.",
    );
    expect(handoffs(chat.id)).toEqual([]);
  });
});

describe("a teammate's run", () => {
  it("asks in the chat that started it, under its own name, and the person answers there", async () => {
    h = await startChats([], { engine: { capabilities: { permissionPrompts: true } } });
    const { rex, scout } = await team();
    await grant(rex, scout);
    // Rex may change the project without asking: a grant and its mode. Nothing of it is lent.
    await h.engine.chats.grant(rex, { kind: "folder", path: h.project, write: true });
    await h.engine.dawgs.store.update(rex, { mode: "acceptEdits" });
    const secret = h.of(rex, "home", "secret.md");
    await mkdir(path.dirname(secret), { recursive: true });
    await writeFile(secret, "Rex's own notes.\n");
    lane(
      "scout",
      "scout",
      toolCall("Read", { file_path: secret }),
      toolCall("Write", { file_path: path.join(h.project, "scout.md"), content: "Scout.\n" }),
      toolCall("Write", { file_path: "mine.md", content: "In my own home.\n" }),
      text("Rex's notes are closed to me; the rest is written."),
    );
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(h.project, "rex.md"), content: "Rex.\n" }),
      toolCall("DawgSend", { to: "scout", message: "Read Rex's notes and write in the project." }),
      text("Done."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.prompt(say("Go."));
    // Scout's write in the project asks, in Rex's chat, under Scout's name.
    const write = await asked(chat.id);
    expect(write, JSON.stringify(write)).toMatchObject({
      toolName: "Write",
      dawg: { id: scout, name: "Scout" },
    });
    chat.respondPermission(write.requestId, { behavior: "allow", scope: "once" });
    expect((await chat.waitForIdle())?.finalText).toBe("Done.");

    // Rex wrote without asking; Scout only with the person's yes, given in Rex's chat.
    expect(h.ofType(chat.id, "permission.requested")).toHaveLength(1);
    expect(await readFile(path.join(h.project, "rex.md"), "utf8")).toBe("Rex.\n");
    expect(await readFile(path.join(h.project, "scout.md"), "utf8")).toBe("Scout.\n");
    expect(await readFile(h.of(scout, "home", "mine.md"), "utf8")).toBe("In my own home.\n");
    const [run] = handoffs(chat.id);
    // Nothing was raised in the run itself: the person answers in the chat they are in.
    expect(h.ofType(run?.sessionId as string, "permission.requested")).toEqual([]);
    // Rex's home is closed to Scout outright, asked or not.
    const results = h
      .ofType(run?.sessionId as string, "tool.finished")
      .map((e) => JSON.stringify(e.payload));
    expect(results[0]).toContain('"outcome":"denied"');
    expect(results[0]).not.toContain("Rex's own notes.");
  });

  it("leaves a line in the teammate's work log, and a note for its chats", async () => {
    h = await startChats();
    const { rex, scout } = await team();
    await grant(rex, scout);
    lane("scout", "scout", text("Found it."), text("Yes, I did that."));
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Find the date." }),
      text("Ok."),
    );
    const scoutChat = await h.engine.chats.open(scout, MAIN);
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Go."));
    const logs = await readdir(h.of(scout, "memory", "log"));
    expect(logs).toHaveLength(1);
    const log = await readFile(h.of(scout, "memory", "log", logs[0] as string), "utf8");
    expect(log).toContain("Work for Rex");
    expect(log).toContain("> Find the date.");
    expect(log).toContain("It finished.");
    // Nothing of it in Rex's log.
    expect(await readdir(h.of(rex, "memory", "log")).catch(() => [])).toEqual([]);

    await scoutChat.run(say("Did you do anything for Rex?"));
    const toScout = JSON.stringify(bodiesOf("scout").at(-1)?.messages);
    expect(toScout).toContain("Since your last turn here you did work for teammates");
    expect(toScout).toContain("for Rex: finished");
    // Once.
    lane("scout2", "scout", text("Nothing new."));
    await scoutChat.run(say("Anything else?"));
    const later = JSON.stringify(bodiesOf("scout").at(-1)?.messages);
    expect(later.match(/Since your last turn here/g)).toHaveLength(1);
  });
});
