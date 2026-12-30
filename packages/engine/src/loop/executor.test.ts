import { readdir } from "node:fs/promises";
import path from "node:path";
import type { PermissionResponse } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AnyTool,
  PermissionDecision,
  PermissionEngine,
  ToolOutput,
  ToolResultMessage,
} from "../contracts/index.ts";
import { createTestToolContext, type TestToolContext } from "../testing/context.ts";
import type { PreparedCall } from "../toolcall/index.ts";
import { writeTool } from "../tools/write/write.ts";
import { type ExecutorHost, executeToolCalls } from "./executor.ts";

function tool(
  name: string,
  readOnly: boolean,
  run: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ToolOutput>,
): AnyTool {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    readOnly,
    permission: () => ({ kind: "none" }),
    execute: (input: Record<string, unknown>, ctx) => run(input, ctx.signal),
  };
}

function ready(name: string, id: string, input: Record<string, unknown> = {}): PreparedCall {
  return {
    status: "ready",
    tool: { name, description: name, parameters: {} },
    input,
    call: { id, name, arguments: JSON.stringify(input) },
    fixes: { repairs: [], coercions: [], nameCorrectedFrom: null, proseFormat: null },
    malformed: false,
  };
}

const delay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    });
  });

interface Recorded {
  host: ExecutorHost;
  appended: ToolResultMessage[];
  events: { event: string; payload: Record<string, unknown> }[];
  timeline: string[];
}

let contexts: TestToolContext[] = [];
afterEach(async () => {
  for (const c of contexts) await c.cleanup();
  contexts = [];
});

async function makeHost(
  tools: AnyTool[],
  options: {
    decide?: PermissionEngine["decide"];
    answer?: () => Promise<PermissionResponse>;
    maxResultChars?: number;
  } = {},
): Promise<Recorded> {
  const test = await createTestToolContext();
  contexts.push(test);
  const appended: ToolResultMessage[] = [];
  const events: Recorded["events"] = [];
  const timeline: string[] = [];
  let n = 0;
  const allow: PermissionDecision = { behavior: "allow", reason: { type: "not_needed" } };
  const host: ExecutorHost = {
    tools: new Map(tools.map((t) => [t.name, t])),
    permissions: { decide: options.decide ?? (() => allow) },
    limits: { maxResultChars: options.maxResultChars ?? 100_000, resultPreviewChars: 10 },
    emit: (event, payload) => {
      events.push({ event, payload: payload as Record<string, unknown> });
    },
    now: () => Date.now(),
    newId: (kind) => `${kind}-${++n}`,
    permissionState: () => ({
      mode: "default",
      rules: { allow: [], ask: [], deny: [] },
      cwd: test.ctx.cwd,
      workingDirectories: [test.ctx.cwd],
      homeDir: test.ctx.cwd,
    }),
    probeContext: () => test.ctx,
    canAskPermission: () => true,
    askPermission: () =>
      options.answer ? options.answer() : Promise.resolve({ behavior: "allow", scope: "once" }),
    allowAlways: async () => {},
    toolContext: ({ signal }) => ({ ...test.ctx, signal }),
    appendResult: async (message) => {
      timeline.push(`append ${message.toolCallId}`);
      appended.push(message);
    },
    saveOutput: (name, content) => test.ctx.saveOutput(name, content),
    quote: (text) => text.replace(/<(\/?)(dawg-note)/gi, "<$1quoted-$2"),
  };
  return { host, appended, events, timeline };
}

const batch = (signal = new AbortController().signal) => ({ turnId: "t", messageId: "m", signal });

describe("the tool executor", () => {
  it("runs neighbouring read-only calls together and appends results in call order", async () => {
    const timeline: string[] = [];
    const slow = (name: string, ms: number) =>
      tool(name, true, async (_input, signal) => {
        timeline.push(`start ${name}`);
        await delay(ms, signal);
        timeline.push(`end ${name}`);
        return { content: [{ type: "text", text: name }] };
      });
    const write = tool("Change", false, async () => {
      timeline.push("start Change");
      return { content: [{ type: "text", text: "changed" }] };
    });
    const r = await makeHost([slow("A", 60), slow("B", 10), write]);
    const results = await executeToolCalls(
      [ready("A", "1"), ready("B", "2"), ready("Change", "3"), ready("A", "4")],
      batch(),
      r.host,
    );
    expect(results.map((x) => x.outcome)).toEqual(["success", "success", "success", "success"]);
    // A and B overlap; B ends first; Change waits for both; the last A waits for Change.
    expect(timeline.slice(0, 4)).toEqual(["start A", "start B", "end B", "end A"]);
    expect(timeline.slice(4)).toEqual(["start Change", "start A", "end A"]);
    expect(r.appended.map((m) => m.toolCallId)).toEqual(["1", "2", "3", "4"]);
    const started = r.events
      .filter((e) => e.event === "tool.started")
      .map((e) => e.payload.toolCallId);
    expect(started).toEqual(["1", "2", "3", "4"]);
  });

  it("turns a throw into an error result that says it is an error", async () => {
    const r = await makeHost([
      tool("Boom", false, async () => {
        throw new Error("kaput");
      }),
      tool("Fails", false, async () => ({
        content: [{ type: "text", text: "no such file" }],
        isError: true,
      })),
    ]);
    const results = await executeToolCalls(
      [ready("Boom", "1"), ready("Fails", "2")],
      batch(),
      r.host,
    );
    expect(results.map((x) => x.outcome)).toEqual(["error", "error"]);
    expect(results[0]?.result.content).toEqual([
      { type: "text", text: "Error: Boom failed: kaput" },
    ]);
    expect(results[1]?.result.content).toEqual([{ type: "text", text: "Error: no such file" }]);
  });

  it("saves a result that is too long and gives the model a preview and the path", async () => {
    const r = await makeHost(
      [tool("Big", true, async () => ({ content: [{ type: "text", text: "z".repeat(500) }] }))],
      {
        maxResultChars: 100,
      },
    );
    const [result] = await executeToolCalls([ready("Big", "c1")], batch(), r.host);
    const text = (result?.result.content[0] as { text: string } | undefined)?.text ?? "";
    expect(text.startsWith("zzzzzzzzzz\n\n[The full result is 500 characters")).toBe(true);
    const file = /saved to (\S+)\. /.exec(text)?.[1] as string;
    expect(file).toContain("Big-c1");
  });

  it("returns invalid calls' errors without running anything", async () => {
    let ran = false;
    const r = await makeHost([
      tool("T", false, async () => {
        ran = true;
        return { content: [] };
      }),
    ]);
    const invalid: PreparedCall = {
      status: "invalid",
      reason: "schema",
      tool: { name: "T", description: "", parameters: {} },
      call: { id: "x", name: "T", arguments: "{}" },
      error: "T was not run: bad input.",
      fixes: { repairs: [], coercions: [], nameCorrectedFrom: null, proseFormat: null },
      malformed: true,
    };
    const [result] = await executeToolCalls([invalid], batch(), r.host);
    expect(ran).toBe(false);
    expect(result?.outcome).toBe("invalid");
    expect(result?.durationMs).toBeNull();
  });

  it("gives every call a result when interrupted, including calls that never started", async () => {
    const controller = new AbortController();
    const r = await makeHost([
      tool("Wait", false, async (_input, signal) => {
        setTimeout(() => controller.abort(), 5);
        await delay(10_000, signal);
        return { content: [] };
      }),
    ]);
    const results = await executeToolCalls(
      [ready("Wait", "1"), ready("Wait", "2")],
      batch(controller.signal),
      r.host,
    );
    expect(results.map((x) => x.outcome)).toEqual(["interrupted", "interrupted"]);
    expect(r.appended.map((m) => m.toolCallId)).toEqual(["1", "2"]);
    const names = r.events.map((e) => `${e.event} ${e.payload.toolCallId}`);
    expect(names).toEqual([
      "tool.started 1",
      "tool.finished 1",
      "tool.started 2",
      "tool.finished 2",
    ]);
  });

  it("denies, and asks then honours the answer", async () => {
    const asks: PermissionDecision = {
      behavior: "ask",
      reason: { type: "mode", mode: "default" },
      suggestions: [],
    };
    const r = await makeHost(
      [tool("T", false, async () => ({ content: [{ type: "text", text: "ran" }] }))],
      {
        decide: () => asks,
        answer: async () => ({ behavior: "deny", message: "no thanks" }),
      },
    );
    const [result] = await executeToolCalls([ready("T", "1")], batch(), r.host);
    expect(result?.outcome).toBe("denied");
    expect((result?.result.content[0] as { text: string } | undefined)?.text).toContain(
      "no thanks",
    );
  });

  describe("a call the tool refuses before it runs (wrong paths)", () => {
    const asks: PermissionDecision = {
      behavior: "ask",
      reason: { type: "mode", mode: "default" },
      suggestions: [],
    };

    /** A tool that refuses input with `bad: true`, and counts what it was asked and what ran. */
    function picky(seen: { refuse: unknown[]; ran: unknown[] }): AnyTool {
      return {
        ...tool("Picky", false, async (input) => {
          seen.ran.push(input);
          return { content: [{ type: "text", text: "ran" }] };
        }),
        refuse: async (input: Record<string, unknown>) => {
          seen.refuse.push(input);
          if (input.bad === "throw") throw new Error("the check broke");
          return input.bad === true ? "Nothing was written. Did you mean b.txt?" : null;
        },
      };
    }

    it("fails the call with the tool's words, and asks nobody", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      let asked = 0;
      const r = await makeHost([picky(seen)], {
        decide: () => asks,
        answer: async () => {
          asked++;
          return { behavior: "allow", scope: "once" };
        },
      });
      // Hooks that would be asked to allow it, and the one for calls that ran and failed.
      let hooks = 0;
      r.host.permissionRequest = async () => {
        hooks++;
        return { behavior: null, message: null, updatedInput: null };
      };
      r.host.postToolUseFailure = async () => {
        hooks++;
      };
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: true })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("error");
      expect(result?.result.content).toEqual([
        { type: "text", text: "Error: Nothing was written. Did you mean b.txt?" },
      ]);
      expect(seen.ran).toEqual([]);
      expect([asked, hooks]).toEqual([0, 0]);
      // The tool never ran.
      expect(result?.durationMs).toBeNull();
      const finished = r.events.filter((e) => e.event === "tool.finished");
      expect(finished.map((e) => e.payload)).toMatchObject([{ toolCallId: "1", outcome: "error" }]);
    });

    it("leaves a call the rules deny denied, without asking the tool", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      const r = await makeHost([picky(seen)], {
        decide: () => ({
          behavior: "deny",
          message: "Denied: plan mode is read-only.",
          reason: { type: "mode", mode: "plan" },
        }),
      });
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: true })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("denied");
      expect(seen).toEqual({ refuse: [], ran: [] });
    });

    it("fails the call before auto mode's judge is asked about it", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      // A call only the mode would ask about: the judge would answer in the person's place.
      const r = await makeHost([picky(seen)], {
        decide: () => ({ ...asks, classifiable: true }),
      });
      let judged = 0;
      r.host.autoMode = {
        judge: async () => {
          judged++;
          throw new Error("the judge must not be asked");
        },
      };
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: true })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("error");
      expect(judged).toBe(0);
      expect(seen.ran).toEqual([]);
    });

    it("runs a call whose answer came back after a restart, without asking the tool", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      const r = await makeHost([picky(seen)]);
      r.host.restoredPermission = () => ({
        suggestions: [],
        wait: async () => ({ behavior: "allow", scope: "once" }),
      });
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: true })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("success");
      expect(seen).toEqual({ refuse: [], ran: [{ bad: true }] });
    });

    it("stops the real Write before anything is made", async () => {
      const r = await makeHost([writeTool], { decide: () => asks });
      const cwd = r.host.probeContext().cwd;
      const end = `${path.basename(path.dirname(cwd))}/${path.basename(cwd)}`;
      const [result] = await executeToolCalls(
        [ready("Write", "1", { file_path: `${end}/notes/a.txt`, content: "x\n" })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("error");
      expect((result?.result.content[0] as { text: string } | undefined)?.text).toBe(
        [
          `Error: Nothing was written: wrong path. A relative path already starts in the working directory, ${cwd}, and this one repeats the end of it.`,
          `Call Write again with file_path "${cwd}/notes/a.txt".`,
          "If the nested folders are what you want, give their full absolute path.",
        ].join("\n"),
      );
      expect(await readdir(cwd)).toEqual([]);
      // The nested folders are made when the full path asks for them, and the path that was
      // meant is written.
      const [nested] = await executeToolCalls(
        [ready("Write", "3", { file_path: `${cwd}/${end}/notes/a.txt`, content: "x\n" })],
        batch(),
        r.host,
      );
      expect(nested?.outcome).toBe("success");
      expect(await readdir(cwd)).toEqual([end.split("/")[0]]);
      const [again] = await executeToolCalls(
        [ready("Write", "2", { file_path: `${cwd}/notes/a.txt`, content: "x\n" })],
        batch(),
        r.host,
      );
      expect(again?.outcome).toBe("success");
      expect((await readdir(cwd)).sort()).toEqual([end.split("/")[0] as string, "notes"].sort());
    });

    it("goes on to the permission check when the tool has nothing against the call", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      let asked = 0;
      const r = await makeHost([picky(seen)], {
        decide: () => asks,
        answer: async () => {
          asked++;
          return { behavior: "allow", scope: "once" };
        },
      });
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: false })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("success");
      expect(seen).toEqual({ refuse: [{ bad: false }], ran: [{ bad: false }] });
      expect(asked).toBe(1);
    });

    it("takes a check that throws as nothing against the call", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      const r = await makeHost([picky(seen)]);
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: "throw" })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("success");
      expect(seen.ran).toEqual([{ bad: "throw" }]);
    });

    it("judges the input a PreToolUse hook gave the call", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      const r = await makeHost([picky(seen)]);
      r.host.preToolUse = async () => ({
        decision: null,
        reason: null,
        updatedInput: { bad: false, from: "hook" },
      });
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: true })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("success");
      expect(seen).toEqual({
        refuse: [{ bad: false, from: "hook" }],
        ran: [{ bad: false, from: "hook" }],
      });
    });

    it("leaves a hook's deny as it is, and is not asked about that call", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      const r = await makeHost([picky(seen)]);
      r.host.preToolUse = async () => ({
        decision: "deny",
        reason: "not today",
        updatedInput: null,
      });
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: true })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("denied");
      expect(seen.refuse).toEqual([]);
    });

    it("runs an input the person's own answer set, without asking the tool again", async () => {
      const seen = { refuse: [] as unknown[], ran: [] as unknown[] };
      let decisions = 0;
      const r = await makeHost([picky(seen)], {
        // Asks about the model's input; allows the one the answer put in its place.
        decide: () =>
          ++decisions === 1 ? asks : { behavior: "allow", reason: { type: "not_needed" } },
        answer: async () => ({ behavior: "allow", scope: "once", updatedInput: { bad: true } }),
      });
      const [result] = await executeToolCalls(
        [ready("Picky", "1", { bad: false })],
        batch(),
        r.host,
      );
      expect(result?.outcome).toBe("success");
      expect(seen).toEqual({ refuse: [{ bad: false }], ran: [{ bad: true }] });
    });
  });

  describe("an answer that changes the input (round 7 review)", () => {
    // A tool whose permission names its target, and rules that ask about "ask-*" targets only
    // once the first answer is in.
    const target = (ran: Record<string, unknown>[]): AnyTool => ({
      ...tool("T", false, async (input) => {
        ran.push(input);
        return { content: [{ type: "text", text: "ran" }] };
      }),
      permission: (input) => ({ kind: "other", specifier: String(input.target) }),
    });
    const decide: PermissionEngine["decide"] = (query) =>
      query.subject.kind === "other" && query.subject.specifier?.startsWith("ask-") === true
        ? { behavior: "ask", reason: { type: "mode", mode: "default" }, suggestions: ["T(ask-*)"] }
        : { behavior: "allow", reason: { type: "not_needed" } };
    const first = (): PermissionDecision => ({
      behavior: "ask",
      reason: { type: "mode", mode: "default" },
      suggestions: [],
    });

    it("asks again about a new input dawg would ask about, and runs it as answered", async () => {
      const ran: Record<string, unknown>[] = [];
      const asked: Record<string, unknown>[] = [];
      const answers: PermissionResponse[] = [
        { behavior: "allow", scope: "once", updatedInput: { target: "ask-b" } },
        { behavior: "allow", scope: "once" },
      ];
      const r = await makeHost([target(ran)], {
        decide: (query, state) =>
          query.subject.kind === "other" && query.subject.specifier === "a"
            ? first()
            : decide(query, state),
      });
      r.host.askPermission = async (request) => {
        asked.push(request.input);
        return answers.shift() as PermissionResponse;
      };
      const [result] = await executeToolCalls([ready("T", "1", { target: "a" })], batch(), r.host);
      expect(asked).toEqual([{ target: "a" }, { target: "ask-b" }]);
      expect(result?.outcome).toBe("success");
      expect(ran).toEqual([{ target: "ask-b" }]);
    });

    it("refuses a second answer that changes the input again", async () => {
      const ran: Record<string, unknown>[] = [];
      const answers: PermissionResponse[] = [
        { behavior: "allow", scope: "once", updatedInput: { target: "ask-b" } },
        { behavior: "allow", scope: "once", updatedInput: { target: "ask-c" } },
      ];
      const r = await makeHost([target(ran)], {
        decide: (query, state) =>
          query.subject.kind === "other" && query.subject.specifier === "a"
            ? first()
            : decide(query, state),
        answer: async () => answers.shift() as PermissionResponse,
      });
      const [result] = await executeToolCalls([ready("T", "1", { target: "a" })], batch(), r.host);
      expect(result?.outcome).toBe("denied");
      expect((result?.result.content[0] as { text: string } | undefined)?.text).toContain(
        "changed this call's input again",
      );
      expect(ran).toEqual([]);
    });

    it("runs a new input dawg would allow without asking again", async () => {
      const ran: Record<string, unknown>[] = [];
      let asks = 0;
      const r = await makeHost([target(ran)], {
        decide: (query, state) =>
          query.subject.kind === "other" && query.subject.specifier === "a"
            ? first()
            : decide(query, state),
        answer: async () => {
          asks += 1;
          return { behavior: "allow", scope: "once", updatedInput: { target: "b" } };
        },
      });
      const [result] = await executeToolCalls([ready("T", "1", { target: "a" })], batch(), r.host);
      expect(asks).toBe(1);
      expect(result?.outcome).toBe("success");
      expect(ran).toEqual([{ target: "b" }]);
    });
  });
});
