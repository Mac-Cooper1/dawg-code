/**
 * Phase 6, milestone 2: from a chat's events to the one line the roster shows of its dawg: what it
 * is doing or what it needs, in a person's words, and never what a command or a page says.
 */
import type { PendingRequest, SessionStatus } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { DawgWork } from "./work.ts";

const ID = "d-00000001";

function chatOf(id: string) {
  let listener: (event: LoggedEvent) => void = () => {};
  const chat = {
    id,
    status: "idle" as SessionStatus,
    queuePosition: null as number | null,
    asks: [] as PendingRequest[],
    pending: () => chat.asks,
    summary: () => ({ queuePosition: chat.queuePosition }),
    subscribe: (heard: typeof listener) => {
      listener = heard;
      return () => {};
    },
  };
  const emit = (event: string, payload: object = {}) =>
    listener({ event, payload } as unknown as LoggedEvent);
  const status = (now: SessionStatus, queuePosition: number | null = null) => {
    Object.assign(chat, { status: now, queuePosition });
    emit("session.status", { status: now, queuePosition });
  };
  return { chat, runtime: chat as unknown as SessionRuntime, emit, status };
}

function start() {
  let told = 0;
  const changed = () => {
    told += 1;
  };
  const work = new DawgWork({ stored: async () => [], changed });
  const { chat, runtime, emit, status } = chatOf("one");
  work.follow(runtime, ID);
  const line = () => work.shown(ID)?.stateDetail ?? null;
  const ask = (request: object) => {
    chat.asks = [request as PendingRequest];
    status("waiting");
    return line();
  };
  return { work, runtime, emit, status, line, ask, told: () => told };
}

describe("what a dawg is doing", () => {
  it.each([
    ["Read", { file_path: "/home/rex/notes.md" }, "Reading notes.md"],
    ["Write", { file_path: "notes.md" }, "Writing notes.md"],
    ["Edit", { file_path: "a/b/c.txt" }, "Editing c.txt"],
    ["Bash", { command: "curl secret" }, "Running a command"],
    ["Grep", { pattern: "secret" }, "Searching files"],
    ["WebSearch", { query: "secret" }, "Searching the web"],
    ["WebFetch", { url: "https://secret" }, "Reading a web page"],
    ["Agent", { prompt: "secret" }, "Splitting the work"],
    ["TodoWrite", {}, "Working"],
    ["Read", null, "Reading a file"],
    ["Read", { file_path: `a${String.fromCodePoint(0x202e)}b.md` }, "Reading a\\u{202e}b.md"],
  ])("%s %j: %s", (toolName, input, words) => {
    const { emit, status, line } = start();
    status("working");
    expect(line()).toBe("Working");
    emit("tool.started", { toolName, input });
    expect(line()).toBe(words);
    status("idle");
    expect(line()).toBeNull();
  });

  it("goes on with the call the person allowed, and says when it waits for the model", () => {
    const { emit, status, line, ask } = start();
    status("working");
    emit("tool.started", { toolName: "Bash", input: { command: "make" } });
    const input = { command: "make" };
    expect(ask({ kind: "permission", request: { toolName: "Bash", input } })).toBe("run a command");
    status("working");
    expect(line()).toBe("Running a command");
    emit("tool.finished", {});
    status("working", 2);
    expect(line()).toBe("Waiting for the model");
    status("working");
    expect(line()).toBe("Working");
    emit("compaction.started");
    expect(line()).toBe("Shortening the conversation");
  });

  it("hears nothing from a token", () => {
    const { emit, status, told } = start();
    status("working");
    const before = told();
    for (let i = 0; i < 100; i += 1) emit("message.delta", { text: "word" });
    expect(told()).toBe(before);
  });
});

describe("what it needs", () => {
  it("follows “Needs you: ” for every kind of request", () => {
    const { work, ask } = start();
    const permission = (toolName: string, input: object) =>
      ask({ kind: "permission", request: { toolName, input } });
    expect(permission("Edit", { file_path: "a/notes.md" })).toBe("change notes.md");
    expect(permission("CronCreate", {})).toBe("use CronCreate");
    expect(permission("Workflow", {})).toBe("split the work");
    expect(ask({ kind: "question" })).toBe("answer a question");
    expect(ask({ kind: "plan" })).toBe("approve a plan");
    expect(ask({ kind: "elicitation" })).toBe("fill in a form");
    expect(work.shown(ID)?.state).toBe("needs-you");
  });

  // Milestone 6 (last check): a teammate's ask, raised in this dawg's chat, is the teammate's,
  // whatever else the request carries: never credited to this dawg.
  it("names the teammate whose ask it is before anything the request carries", () => {
    const { ask } = start();
    const scout = { id: "d-scout001", name: "Scout", handle: "scout" };
    const proposal = { by: { dawgId: scout.id, name: "Scout" }, name: "Pepper" };
    const edit = { by: { dawgId: scout.id, name: "Scout" }, changes: {} };
    const asked = (request: object) =>
      ask({ kind: "permission", request: { toolName: "DawgCreate", input: {}, ...request } });
    expect(asked({ askedBy: scout, dawg: proposal })).toBe("Scout: use DawgCreate");
    expect(asked({ askedBy: scout, dawgEdit: edit })).toBe("Scout: use DawgCreate");
    expect(asked({ dawg: proposal })).toBe("a new dawg");
  });

  it("comes before what another of its chats is doing, and goes with its chat", () => {
    const { work, runtime, ask } = start();
    const second = chatOf("two");
    work.follow(second.runtime, ID);
    second.status("working");
    ask({ kind: "question" });
    expect(work.shown(ID)?.state).toBe("needs-you");
    work.closed(runtime, ID);
    expect(work.shown(ID)).toEqual({ state: "working", stateDetail: "Working" });
    expect(work.shown("d-00000002")).toBeNull();
  });
});
