/**
 * `dawg acp` end to end, the rest of stable ACP v1: `session/close` and `session/delete`, the
 * config options (model, effort, mode), questions and MCP servers' requests for input as
 * `elicitation/create`, and images checked against the session's current model. As in
 * ./acp.test.ts: the real command as a child process, driven by the ACP library's own client.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, request as forward } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ClientCapabilities,
  ContentBlock,
  SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";
import { type MockModel, stalled, text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentText,
  alive,
  allowOnce,
  closeEditor,
  descendants,
  type Editor,
  editor,
  expectPureStdout,
  ofKind,
  withTitles,
} from "../__fixtures__/acp-editor.ts";
import { type Harness, startHarness, until } from "../__fixtures__/harness.ts";
import { EXIT } from "../exit-codes.ts";

const FORMS_SERVER = fileURLToPath(
  new URL("../../../engine/src/mcp/__fixtures__/elicit-server.ts", import.meta.url),
);
const PAGES_SERVER = fileURLToPath(
  new URL("../../../engine/src/mcp/__fixtures__/url-server.ts", import.meta.url),
);

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

let h: Harness | null = null;
const cleanups: (() => Promise<void>)[] = [];
const pids: number[] = [];
afterEach(async () => {
  await h?.close();
  h = null;
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const pid of pids.splice(0)) {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

/**
 * An endpoint that lists two models, one that reads images and one that does not, both answered
 * by the scripted model behind it (everything but the listing goes through to it).
 */
async function twoModels(mock: MockModel): Promise<string> {
  const target = new URL(mock.url);
  const server = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/v1/models" || req.url === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "seeing-model",
              object: "model",
              context_length: 32_768,
              architecture: { input_modalities: ["text", "image"] },
            },
            {
              id: "text-model",
              object: "model",
              context_length: 32_768,
              architecture: { input_modalities: ["text"] },
            },
          ],
        }),
      );
      return;
    }
    const upstream = forward(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

/** The engine's pages MCP server (streamable HTTP, -32042 until a page is done); its URL. */
async function pagesServer(): Promise<string> {
  const child = spawn(process.execPath, [PAGES_SERVER], { stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  });
  let out = "";
  child.stdout?.setEncoding("utf8");
  return new Promise<string>((resolve, reject) => {
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
      const line = out.split("\n")[0];
      if (out.includes("\n") && line !== undefined)
        resolve((JSON.parse(line) as { url: string }).url);
    });
    child.once("exit", () => reject(new Error(`the pages server ended: ${out}`)));
  });
}

/** The forms MCP server for every session (the person's own config), its tools allowed. */
async function withForms(harness: Harness): Promise<void> {
  await mkdir(harness.dawgHome, { recursive: true });
  await writeFile(
    path.join(harness.dawgHome, "mcp.json"),
    JSON.stringify({ mcpServers: { forms: { command: process.execPath, args: [FORMS_SERVER] } } }),
  );
  await writeFile(
    path.join(harness.dawgHome, "settings.json"),
    JSON.stringify({ permissions: { allow: ["mcp__forms"] } }),
  );
}

/** What the model was sent in the `index`th request of the main lane (a tool's result). */
function sentBack(harness: Harness, index: number): string {
  return JSON.stringify(harness.mock.chatRequests.filter((r) => r.lane === "main")[index]?.body);
}

/** The last tool result the model was sent in the `index`th request of the main lane. */
function lastResult(harness: Harness, index: number): string {
  const body = harness.mock.chatRequests.filter((r) => r.lane === "main")[index]?.body as
    | { messages?: { role?: string; content?: unknown }[] }
    | undefined;
  const results = (body?.messages ?? []).filter((m) => m.role === "tool");
  return JSON.stringify(results.at(-1)?.content ?? null);
}

const mainRequests = (harness: Harness) =>
  harness.mock.chatRequests.filter((r) => r.lane === "main").length;

function current(options: readonly SessionConfigOption[], id: string): unknown {
  const option = options.find((o) => o.id === id) as { currentValue?: unknown } | undefined;
  return option?.currentValue;
}

function choicesOf(options: readonly SessionConfigOption[], id: string): unknown[] {
  const option = options.find((o) => o.id === id) as
    | { options?: { value?: unknown }[] }
    | undefined;
  return (option?.options ?? []).map((o) => o.value);
}

const prompt = (ed: Editor, sessionId: string, words: string) =>
  ed.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: words }] });

const QUESTION = {
  questions: [
    {
      question: "Which color?",
      header: "Color",
      options: [{ label: "Red" }, { label: "Blue", description: "the cool one" }],
      multiSelect: false,
    },
  ],
};

describe("dawg acp: closing and deleting sessions", () => {
  it("advertises close and delete, whatever the editor shows", async () => {
    h = await startHarness();
    const both: ClientCapabilities[] = [{}, { elicitation: { form: {}, url: {} } }];
    for (const capabilities of both) {
      const ed = editor(h);
      const init = await ed.agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: capabilities,
      });
      expect(init.agentCapabilities?.sessionCapabilities).toEqual({
        list: {},
        resume: {},
        close: {},
        delete: {},
        fork: {},
        archive: {},
        status: {},
        title: {},
      });
      expect((await closeEditor(ed)).code).toBe(EXIT.ok);
      expectPureStdout(ed.child);
    }
  });

  it("closes a session during a turn: it is cancelled, what it started stops, and it opens again", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("Monitor", { description: "app log", command: "tail -n +1 -f some.log" }),
        stalled(text("never ends")),
        text("Back again."),
      ]),
    });
    await writeFile(path.join(h.project, "some.log"), "");
    const harness = h;
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    ed.answer = allowOnce;
    const running = prompt(ed, sessionId, "watch it");
    const tails = await descendants(ed.child, "tail -n +1 -f some.log");
    pids.push(...tails);
    await until(() => mainRequests(harness) >= 2, "the turn's second request");

    expect(await ed.agent.request("session/close", { sessionId })).toEqual({});
    expect((await running).stopReason).toBe("cancelled");
    await until(() => !tails.some(alive), "the monitor's tail to stop", 5_000);
    // No longer open here: a prompt is refused, and closing it again (or what never was open)
    // succeeds.
    await expect(prompt(ed, sessionId, "still there?")).rejects.toMatchObject({ code: -32002 });
    expect(await ed.agent.request("session/close", { sessionId })).toEqual({});
    expect(await ed.agent.request("session/close", { sessionId: "never-open" })).toEqual({});

    // It can be loaded again, on the same connection, and goes on.
    const before = ed.updates.length;
    await ed.agent.request("session/load", { sessionId, cwd: h.project, mcpServers: [] });
    expect(
      ofKind(ed.updates.slice(before), "user_message_chunk").some(
        (u) => u.content.type === "text" && u.content.text === "watch it",
      ),
    ).toBe(true);
    expect((await prompt(ed, sessionId, "and now")).stopReason).toBe("end_turn");
    expect(agentText(ed.updates.slice(before))).toContain("Back again.");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("deletes a listed session for good, one open here after closing it, and refuses the rest", async () => {
    h = await startHarness({ script: withTitles([text("One."), text("Two."), text("Three.")]) });
    const first = editor(h);
    await first.initialize();
    const kept = await first.newSession();
    const openHere = await first.newSession();
    const third = await first.newSession();
    await prompt(first, kept, "one");
    await prompt(first, openHere, "two");
    await prompt(first, third, "three");
    const ids = async (ed: Editor) =>
      (await ed.agent.request("session/list", {})).sessions.map((s) => s.sessionId);
    expect(await ids(first)).toEqual(expect.arrayContaining([kept, openHere, third]));

    // Open on this connection: closed here, then deleted.
    expect(await first.agent.request("session/delete", { sessionId: openHere })).toEqual({});
    expect(await ids(first)).not.toContain(openHere);
    await expect(prompt(first, openHere, "still there?")).rejects.toMatchObject({
      code: -32002,
    });
    expect((await closeEditor(first)).code).toBe(EXIT.ok);

    // Another process has it open: the engine refuses, and it stays.
    const holder = editor(h);
    await holder.initialize();
    await holder.agent.request("session/load", {
      sessionId: third,
      cwd: h.project,
      mcpServers: [],
    });
    const other = editor(h);
    await other.initialize();
    await expect(other.agent.request("session/delete", { sessionId: third })).rejects.toMatchObject(
      { code: -32602, message: expect.stringContaining("another process") },
    );
    expect(await ids(other)).toContain(third);

    // Not open anywhere: deleted, and it cannot be loaded any more.
    expect(await other.agent.request("session/delete", { sessionId: kept })).toEqual({});
    expect(await ids(other)).not.toContain(kept);
    await expect(
      other.agent.request("session/load", { sessionId: kept, cwd: h.project, mcpServers: [] }),
    ).rejects.toBeDefined();
    expect((await closeEditor(other)).code).toBe(EXIT.ok);
    expect((await closeEditor(holder)).code).toBe(EXIT.ok);

    // An id it does not list is an error (the ACP library takes -32002 as "already gone", so
    // this one is read off the wire).
    const raw = h.spawn(["acp", "--endpoint", h.mock.baseUrl]);
    const send = (message: object) => raw.process.stdin?.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
    send({ jsonrpc: "2.0", id: 2, method: "session/delete", params: { sessionId: "no-such" } });
    send({ jsonrpc: "2.0", id: 3, method: "session/delete", params: { sessionId: openHere } });
    // The ACP library runs requests side by side, so the two answers can come in either order:
    // wait for both.
    await raw.waitForStdout(/^(?=[\s\S]*"id":2[,}])(?=[\s\S]*"id":3[,}])/);
    const answers = raw
      .stdout()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { id?: number; error?: { code: number; message: string } });
    for (const id of [2, 3]) {
      expect(answers.find((a) => a.id === id)?.error).toMatchObject({
        code: -32002,
        message: expect.stringContaining("There is no session"),
      });
    }
    raw.process.stdin?.end();
    expect((await raw.exited).code).toBe(EXIT.ok);
  });
});

describe("dawg acp: config options", () => {
  const levels = { reasoning_effort_levels: ["low", "medium", "high"] };

  it("offers the model, effort and mode, sets them through dawg, and checks images per model", async () => {
    h = await startHarness({
      script: withTitles([text("I see it.")]),
      mock: { templateCaps: levels },
    });
    const harness = h;
    const ed = editor(h, ["--model", "seeing-model"], await twoModels(h.mock));
    const init = await ed.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(init.agentCapabilities?.promptCapabilities?.image).toBe(true);
    const created = await ed.agent.request("session/new", { cwd: h.project, mcpServers: [] });
    const { sessionId } = created;
    const options = created.configOptions ?? [];
    expect(options.map((o) => [o.id, o.category])).toEqual([
      ["model", "model"],
      ["effort", "thought_level"],
      ["mode", "mode"],
    ]);
    expect(current(options, "model")).toBe("seeing-model");
    expect(choicesOf(options, "model")).toEqual(["seeing-model", "text-model"]);
    expect(current(options, "effort")).toBe("auto");
    expect(choicesOf(options, "effort")).toEqual(["auto", "low", "medium", "high"]);
    expect(current(options, "mode")).toBe("default");
    expect(choicesOf(options, "mode")).toEqual(created.modes?.availableModes.map((m) => m.id));

    const set = (configId: string, value: string) =>
      ed.agent.request("session/set_config_option", { sessionId, configId, value });
    expect(current((await set("effort", "high")).configOptions, "effort")).toBe("high");
    const switched = (await set("model", "text-model")).configOptions;
    expect(current(switched, "model")).toBe("text-model");
    // The level carries over: the other model takes the same ones.
    expect(current(switched, "effort")).toBe("high");
    const planning = (await set("mode", "plan")).configOptions;
    expect(current(planning, "mode")).toBe("plan");
    await until(
      () => ofKind(ed.updates, "current_mode_update").some((u) => u.currentModeId === "plan"),
      "the mode update",
    );
    expect(current((await set("mode", "default")).configOptions, "mode")).toBe("default");
    // What does not exist is an error, and changes nothing.
    for (const [configId, value] of [
      ["model", "no-such-model"],
      ["effort", "extreme"],
      ["mode", "yolo"],
      ["temperature", "hot"],
    ] as const) {
      await expect(set(configId, value)).rejects.toMatchObject({ code: -32602 });
    }
    // The editor's own changes come back in the answers, not as updates.
    await new Promise((r) => setTimeout(r, 100));
    expect(ofKind(ed.updates, "config_option_update")).toEqual([]);

    // Images were offered for the model the session started with; this one cannot read them.
    const image: ContentBlock[] = [
      { type: "text", text: "what is this?" },
      { type: "image", mimeType: "image/png", data: PNG_1PX },
    ];
    const refused = await ed.agent.request("session/prompt", { sessionId, prompt: image });
    expect(refused.stopReason).toBe("refusal");
    expect(agentText(ed.updates)).toContain("This session's model, text-model, cannot read images");
    expect(mainRequests(harness)).toBe(0);
    await set("model", "seeing-model");
    const seen = await ed.agent.request("session/prompt", { sessionId, prompt: image });
    expect(seen.stopReason).toBe("end_turn");
    expect(agentText(ed.updates)).toContain("I see it.");
    expect(sentBack(harness, 0)).toContain("image");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("tells the editor when the model, effort or mode change inside dawg", async () => {
    h = await startHarness({
      script: withTitles([toolCall("ExitPlanMode", { plan: "1. Look" }), text("Planned.")]),
      mock: { templateCaps: levels },
    });
    const ed = editor(h, ["--model", "seeing-model"], await twoModels(h.mock));
    await ed.initialize();
    const sessionId = await ed.newSession();
    const updates = () => ofKind(ed.updates, "config_option_update");

    await prompt(ed, sessionId, "/effort low");
    await until(() => updates().length === 1, "the update for /effort");
    expect(current(updates()[0]?.configOptions ?? [], "effort")).toBe("low");

    await prompt(ed, sessionId, "/model text-model");
    await until(() => updates().length === 2, "the update for /model");
    expect(current(updates()[1]?.configOptions ?? [], "model")).toBe("text-model");

    await ed.agent.request("session/set_config_option", {
      sessionId,
      configId: "mode",
      value: "plan",
    });
    ed.answer = () => ({ outcome: { outcome: "selected", optionId: "approve" } });
    expect((await prompt(ed, sessionId, "plan it")).stopReason).toBe("end_turn");
    await until(() => updates().length === 3, "the update for the approved plan");
    expect(current(updates()[2]?.configOptions ?? [], "mode")).toBe("default");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });
});

describe("dawg acp: questions and forms", () => {
  it("puts the model's questions to an editor that shows forms: answered, declined, cancelled, malformed", async () => {
    const asks = [0, 1, 2, 3, 4].flatMap((n) => [
      toolCall("AskUserQuestion", QUESTION),
      text(`Noted ${n}.`),
    ]);
    h = await startHarness({ script: withTitles(asks) });
    const harness = h;
    const ed = editor(h);
    await ed.initialize({ elicitation: { form: {} } });
    const sessionId = await ed.newSession();

    ed.answerForm = () => ({ action: "accept", content: { q1: "Blue", q1_own: "because" } });
    expect((await prompt(ed, sessionId, "ask me")).stopReason).toBe("end_turn");
    const [form] = ed.forms;
    expect(form).toMatchObject({
      mode: "form",
      sessionId,
      message: expect.stringContaining("Which color?"),
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Color",
            oneOf: [
              { const: "Red", title: "Red" },
              { const: "Blue", title: "Blue", description: "the cool one" },
            ],
          },
          q1_own: { type: "string" },
        },
      },
    });
    // The form belongs to the tool call the editor was shown.
    const call = ofKind(ed.updates, "tool_call").find((c) => c.title.includes("AskUserQuestion"));
    expect(form && "toolCallId" in form ? form.toolCallId : null).toBe(
      call?.toolCallId ?? "missing",
    );
    expect(lastResult(harness, 1)).toContain("Answer: Blue (note: because)");

    const answers: unknown[] = [
      { action: "decline" },
      { action: "cancel" },
      { action: "accept", content: { q1: "Green" } },
      { action: "maybe" },
    ];
    for (const [i, answer] of answers.entries()) {
      ed.answerForm = () => answer;
      expect((await prompt(ed, sessionId, `ask again ${i}`)).stopReason).toBe("end_turn");
      const back = lastResult(harness, 3 + 2 * i);
      expect(back, JSON.stringify(answer)).toContain("closed the questions without answering");
      expect(back).not.toContain("The person answered");
    }
    expect(ed.forms).toHaveLength(5);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("withdraws a form when the prompt is cancelled, and a late answer counts for nothing", async () => {
    h = await startHarness({
      script: withTitles([toolCall("AskUserQuestion", QUESTION), text("After.")]),
    });
    const harness = h;
    const ed = editor(h);
    await ed.initialize({ elicitation: { form: {} } });
    const sessionId = await ed.newSession();
    let late: (answer: unknown) => void = () => {};
    let withdrawn: AbortSignal | null = null;
    const shown = new Promise<void>((resolve) => {
      ed.answerForm = (_request, signal) =>
        new Promise((settle) => {
          late = settle;
          withdrawn = signal;
          resolve();
        });
    });
    const running = prompt(ed, sessionId, "ask me");
    await shown;
    await ed.agent.notify("session/cancel", { sessionId });
    expect((await running).stopReason).toBe("cancelled");
    await until(() => (withdrawn as AbortSignal | null)?.aborted === true, "the form withdrawn");
    late({ action: "accept", content: { q1: "Red" } });
    await new Promise((r) => setTimeout(r, 200));

    ed.answerForm = () => ({ action: "accept", content: { q1: "Red" } });
    expect((await prompt(ed, sessionId, "go on")).stopReason).toBe("end_turn");
    expect(sentBack(harness, 1)).not.toContain("The person answered");
    expect(ed.forms).toHaveLength(1);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("puts an MCP server's form and page to the editor, naming the server", async () => {
    const tools = ["ask_name", "ask_name", "ask_name", "ask_name", "book", "sign_in"].flatMap(
      (tool, n) => [toolCall(`mcp__forms__${tool}`), text(`Done ${n}.`)],
    );
    h = await startHarness({ script: withTitles(tools) });
    await withForms(h);
    const harness = h;
    const ed = editor(h);
    await ed.initialize({ elicitation: { form: {}, url: {} } });
    const sessionId = await ed.newSession();

    ed.answerForm = () => ({ action: "accept", content: { name: "Ada" } });
    expect((await prompt(ed, sessionId, "my name")).stopReason).toBe("end_turn");
    const call = ofKind(ed.updates, "tool_call").find((c) => c.title.includes("ask_name"));
    expect(ed.forms[0]).toMatchObject({
      mode: "form",
      sessionId,
      toolCallId: call?.toolCallId,
      message: 'The MCP server "forms" asks: What should I call you?',
      requestedSchema: {
        type: "object",
        properties: { name: { type: "string", title: "Your name", minLength: 1 } },
        required: ["name"],
      },
    });
    expect(lastResult(harness, 1)).toContain("Hello, Ada.");

    // Declined, cancelled, or an answer that does not fit the form: the server is told no.
    const answers: unknown[] = [
      { action: "decline" },
      { action: "cancel" },
      { action: "accept", content: { name: 42 } },
    ];
    for (const [i, answer] of answers.entries()) {
      ed.answerForm = () => answer;
      expect((await prompt(ed, sessionId, `again ${i}`)).stopReason).toBe("end_turn");
      expect(lastResult(harness, 3 + 2 * i), JSON.stringify(answer)).toContain("decline");
      expect(lastResult(harness, 3 + 2 * i)).not.toContain("Hello");
    }

    // Every kind of field ACP's forms take.
    ed.answerForm = () => ({
      action: "accept",
      content: {
        name: "Ada",
        email: "ada@example.com",
        guests: 3,
        room: "garden",
        extras: ["cake"],
      },
    });
    await prompt(ed, sessionId, "book");
    const book = ed.forms[4] as { mode?: string; requestedSchema?: { properties?: unknown } };
    expect(book.mode).toBe("form");
    expect(book.requestedSchema?.properties).toMatchObject({
      room: { type: "string", oneOf: [{ const: "main" }, { const: "garden" }], default: "main" },
      extras: {
        type: "array",
        items: { anyOf: [{ const: "cake" }, { const: "flowers" }, { const: "music" }] },
      },
      guests: { type: "integer", minimum: 1, maximum: 10, default: 2 },
      outside: { type: "boolean", default: false },
    });
    expect(lastResult(harness, 9)).toContain('booked: {\\"name\\":\\"Ada\\"');

    // A page to open, in URL mode.
    ed.answerForm = () => ({ action: "accept" });
    await prompt(ed, sessionId, "sign in");
    expect(ed.forms[5]).toMatchObject({
      mode: "url",
      sessionId,
      url: "https://example.com/connect?session=test",
      message: expect.stringContaining('The MCP server "forms" asks you to open a page'),
    });
    expect(lastResult(harness, 11)).toContain("sign in: accept");
    expect(ed.forms).toHaveLength(6);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  /** An editor with forms and pages, and the pages server for every session, allowed. */
  async function withPages(
    replies: ReturnType<typeof toolCall>[],
    elicitation: Record<string, object> = { form: {}, url: {} },
  ): Promise<{ harness: Harness; ed: Editor; sessionId: string; pages: string }> {
    h = await startHarness({ script: withTitles(replies) });
    const pages = await pagesServer();
    await mkdir(h.dawgHome, { recursive: true });
    await writeFile(
      path.join(h.dawgHome, "mcp.json"),
      JSON.stringify({ mcpServers: { pages: { type: "http", url: pages } } }),
    );
    await writeFile(
      path.join(h.dawgHome, "settings.json"),
      JSON.stringify({ permissions: { allow: ["mcp__pages"] } }),
    );
    const ed = editor(h);
    await ed.initialize({ elicitation });
    return { harness: h, ed, sessionId: await ed.newSession(), pages };
  }

  /** The form that asks whether the person is done on a page, as dawg sent it. */
  const doneForm = (ed: Editor) =>
    ed.forms.find((f) => JSON.stringify(f).includes('"done"')) as
      | { mode?: string; message?: string }
      | undefined;

  it("tells the editor when a page the server waits on is done, taking back its form", async () => {
    const { harness, ed, sessionId, pages } = await withPages([
      toolCall("mcp__pages__files"),
      text("Listed."),
    ]);
    // The person opens the page and finishes there; the server says so to dawg, which takes back
    // the form that asks whether they are done, and tells the editor.
    let withdrawn: AbortSignal | null = null;
    ed.answerForm = (request, signal) => {
      const { url } = request as { url?: string };
      if (url !== undefined) {
        setTimeout(() => void fetch(url).then((r) => r.text()), 100);
        return { action: "accept" };
      }
      withdrawn = signal;
      return new Promise((settle) =>
        signal.addEventListener("abort", () => settle({ action: "decline" })),
      );
    };
    expect((await prompt(ed, sessionId, "list my files")).stopReason).toBe("end_turn");
    const page = ed.forms[0] as { mode?: string; url?: string; elicitationId?: string };
    expect(page).toMatchObject({
      mode: "url",
      url: `${pages.replace(/\/mcp$/, "")}/connect?id=files-1`,
    });
    expect(doneForm(ed)?.message).toContain("waits until you are done on the page");
    expect((withdrawn as AbortSignal | null)?.aborted).toBe(true);
    expect(ed.completed).toEqual([page.elicitationId]);
    expect(lastResult(harness, 1)).toContain("3 files: a.txt, b.txt, c.txt");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("goes on when the person says they are done on a page the server never says is done", async () => {
    const { harness, ed, sessionId } = await withPages([
      toolCall("mcp__pages__files"),
      text("Listed."),
    ]);
    // The server sends no completion (it is optional): only the person can say they are done.
    let visited: Promise<unknown> = Promise.resolve();
    ed.answerForm = async (request) => {
      const { url } = request as { url?: string };
      if (url !== undefined) {
        visited = fetch(`${url}&quiet=1`).then((r) => r.text());
        return { action: "accept" };
      }
      await visited;
      return { action: "accept", content: { done: true } };
    };
    // No session/cancel: the prompt ends by itself.
    expect((await prompt(ed, sessionId, "list my files")).stopReason).toBe("end_turn");
    expect(ed.forms.map((f) => f.mode)).toEqual(["url", "form"]);
    expect(lastResult(harness, 1)).toContain("3 files: a.txt, b.txt, c.txt");
    // The engine's request was answered "accept": the page is done with, as the editor is told.
    expect(ed.completed).toEqual([(ed.forms[0] as { elicitationId?: string }).elicitationId]);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("asks whether the person is done on a page the server cannot say is done", async () => {
    const { harness, ed, sessionId } = await withPages([
      toolCall("mcp__pages__no_id"),
      text("Ok."),
    ]);
    // The page has no elicitationId: only the person can say they are done there.
    let visited: Promise<unknown> = Promise.resolve();
    ed.answerForm = async (request) => {
      const { url } = request as { url?: string };
      if (url !== undefined) {
        visited = fetch(url).then((r) => r.text());
        return { action: "accept" };
      }
      await visited;
      return { action: "accept", content: { done: true } };
    };
    expect((await prompt(ed, sessionId, "finish it")).stopReason).toBe("end_turn");
    expect(ed.forms.map((f) => f.mode)).toEqual(["url", "form"]);
    expect(doneForm(ed)?.message).toContain("waits until you are done on the page");
    expect(lastResult(harness, 1)).toContain("no id: done");
    expect(ed.completed).toEqual([(ed.forms[0] as { elicitationId?: string }).elicitationId]);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("takes opening a page as the answer when the server cannot say it is done and the editor has no forms", async () => {
    const { harness, ed, sessionId } = await withPages(
      [toolCall("mcp__pages__no_id"), text("Ok.")],
      { url: {} },
    );
    ed.answerForm = async (request) => {
      const { url } = request as { url?: string };
      if (url !== undefined) await fetch(url).then((r) => r.text());
      return { action: "accept" };
    };
    expect((await prompt(ed, sessionId, "finish it")).stopReason).toBe("end_turn");
    expect(ed.forms.map((f) => f.mode)).toEqual(["url"]);
    expect(lastResult(harness, 1)).toContain("no id: done");
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("sends a subagent's answer on after the editor's prompt ended: the request is the subagent's", async () => {
    h = await startHarness({
      script: {
        replies: [],
        lanes: {
          title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] },
          helper: {
            match: { system: "You are the helper agent" },
            replies: [toolCall("mcp__forms__ask_name"), text("helper done")],
          },
          woken: { match: { bodyIncludes: "helper done" }, replies: [text("Noted.")] },
          parent: {
            match: { lastUser: "Start the helper" },
            replies: [
              toolCall("Agent", {
                description: "Help out",
                prompt: "Ask the person's name.",
                subagent_type: "helper",
                run_in_background: true,
              }),
              // The editor's turn ends while the helper's form is open.
              text("Started it.", { pacing: { firstEventDelayMs: 2_000 } }),
            ],
          },
        },
      },
    });
    await withForms(h);
    await mkdir(path.join(h.dawgHome, "agents"), { recursive: true });
    await writeFile(
      path.join(h.dawgHome, "agents", "helper.md"),
      "---\nname: helper\ndescription: Helps\n---\nYou help.\n",
    );
    const harness = h;
    const ed = editor(h);
    await ed.initialize({ elicitation: { form: {} } });
    const sessionId = await ed.newSession();
    let ended = false;
    let withdrawn: AbortSignal | null = null;
    ed.answerForm = async (_request, signal) => {
      withdrawn = signal;
      await until(() => ended, "the prompt to end", 20_000);
      return { action: "accept", content: { name: "Ada" } };
    };
    expect((await prompt(ed, sessionId, "Start the helper")).stopReason).toBe("end_turn");
    ended = true;
    expect(ed.forms[0]?.message).toContain("during a call of the helper agent");
    const helper = () => harness.mock.chatRequests.filter((r) => r.lane === "helper");
    await until(() => helper().length >= 2, "the helper's next request", 20_000);
    const back = JSON.stringify(
      (
        (helper()[1]?.body as { messages?: { role?: string; content?: unknown }[] } | undefined)
          ?.messages ?? []
      )
        .filter((m) => m.role === "tool")
        .at(-1)?.content,
    );
    expect(back).toContain("Hello, Ada.");
    expect((withdrawn as AbortSignal | null)?.aborted).toBe(false);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });

  it("keeps today's answers for an editor without forms, and pages for one that opens them", async () => {
    h = await startHarness({
      script: withTitles([
        toolCall("AskUserQuestion", QUESTION),
        toolCall("mcp__forms__ask_name"),
        text("Nobody answered."),
        toolCall("mcp__forms__sign_in"),
        text("No page."),
      ]),
    });
    await withForms(h);
    const harness = h;
    const ed = editor(h);
    await ed.initialize();
    const sessionId = await ed.newSession();
    expect((await prompt(ed, sessionId, "ask me")).stopReason).toBe("end_turn");
    expect(lastResult(harness, 1)).toContain("No one can answer questions");
    expect(lastResult(harness, 2)).toContain("nobody can answer such a request");
    expect(ed.forms).toEqual([]);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);

    // Forms but not pages: the page is declined, never turned into a form.
    const forms = editor(h);
    await forms.initialize({ elicitation: { form: {} } });
    const next = await forms.newSession();
    await prompt(forms, next, "sign in");
    expect(lastResult(harness, 4)).toContain("sign in: decline");
    expect(forms.forms).toEqual([]);
    expect((await closeEditor(forms)).code).toBe(EXIT.ok);
    expectPureStdout(forms.child);
  });

  it("asks nothing for a turn dawg started by itself: nobody can answer it", async () => {
    h = await startHarness({
      script: {
        replies: [],
        lanes: {
          title: { match: { hasTools: false }, replies: [text("A title"), text("A title")] },
          helper: {
            match: { system: "You are the helper agent" },
            // Done after the editor's turn ended, so dawg starts a turn of its own.
            replies: [text("helper done", { pacing: { firstEventDelayMs: 1_500 } })],
          },
          woken: {
            match: { bodyIncludes: "helper done" },
            replies: [
              toolCall("AskUserQuestion", QUESTION),
              toolCall("mcp__forms__ask_name"),
              text("Guessed."),
            ],
          },
          parent: {
            match: { lastUser: "Start the helper" },
            replies: [
              toolCall("Agent", {
                description: "Help out",
                prompt: "Say you are done.",
                subagent_type: "helper",
                run_in_background: true,
              }),
              text("Started it."),
            ],
          },
        },
      },
    });
    await withForms(h);
    await mkdir(path.join(h.dawgHome, "agents"), { recursive: true });
    await writeFile(
      path.join(h.dawgHome, "agents", "helper.md"),
      "---\nname: helper\ndescription: Helps\n---\nYou help.\n",
    );
    const harness = h;
    const ed = editor(h);
    await ed.initialize({ elicitation: { form: {}, url: {} } });
    const sessionId = await ed.newSession();
    ed.answerForm = () => ({ action: "accept", content: { q1: "Red", name: "Ada" } });
    expect((await prompt(ed, sessionId, "Start the helper")).stopReason).toBe("end_turn");
    // The turn dawg starts is shown as it runs.
    await until(() => agentText(ed.updates).includes("Guessed."), "dawg's own turn", 20_000);
    const woken = harness.mock.chatRequests.filter((r) => r.lane === "woken");
    expect(JSON.stringify(woken[1]?.body)).toContain("No one can answer questions");
    expect(JSON.stringify(woken[2]?.body)).toContain("nobody can answer such a request");
    expect(ed.forms).toEqual([]);
    expect((await closeEditor(ed)).code).toBe(EXIT.ok);
    expectPureStdout(ed.child);
  });
});
