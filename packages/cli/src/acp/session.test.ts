/**
 * Whose requests reach the editor: only those of the turn the editor's prompt started (and its
 * subagents' while that turn runs), never a turn dawg started by itself, even while the prompt
 * waits for that turn to end. Against a pretend engine client and editor.
 */
import { ErrorCodes, RpcError } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { AcpSession } from "./session.ts";

const AGENT = { agentId: "agent-1", sessionId: "s2", agentType: "Explore", description: "look" };

interface Options {
  /** The `elicitation/create` modes the editor shows; none by default. */
  elicitation?: { form: boolean; url: boolean };
  /** The editor's answer to a form; `signal` aborts when dawg takes the form back. */
  form?: (params: Record<string, unknown>, signal: AbortSignal | undefined) => unknown;
  /** How long an editor without forms waits on a page's server. */
  pageWaitMs?: number;
  /** The models the model option lists. */
  models?: () => Promise<{ id: string; contextWindow: number; vision: boolean }[]>;
  /** The engine's refusal of a request, if any. */
  refuse?: (method: string) => Error | null;
  allowedModes?: string[];
  /** Round 8: the editor takes `plan_update` and `compaction_update`. */
  plans?: boolean;
  compaction?: boolean;
}

/** `startTurn` answers session.prompt: the turn's id, or a SessionBusy error to throw. */
function setup(
  startTurn: (t: { request: typeof request }) => Promise<string | RpcError>,
  options: Options = {},
) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
      const refused = options.refuse?.(method) ?? null;
      if (refused !== null) throw refused;
      if (method === "session.prompt") {
        const answer = await startTurn({ request });
        if (answer instanceof RpcError) throw answer;
        return { turnId: answer };
      }
      return {};
    },
    onEvent: () => () => {},
  };
  const asked: unknown[] = [];
  const forms: Record<string, unknown>[] = [];
  const answering: boolean[] = [];
  const notified: { method: string; params: Record<string, unknown> }[] = [];
  const editor = {
    async request(
      method: string,
      params: Record<string, unknown>,
      sending?: { cancellationSignal?: AbortSignal },
    ) {
      if (method === "elicitation/create") {
        forms.push(params);
        return (await options.form?.(params, sending?.cancellationSignal)) ?? { action: "decline" };
      }
      asked.push(params);
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    },
    async notify(method: string, params: Record<string, unknown>) {
      notified.push({ method, params });
    },
  };
  const session = new AcpSession(
    {
      client: client as never,
      acp: editor as never,
      notices: false,
      plans: options.plans ?? false,
      compaction: options.compaction ?? false,
      images: false,
      elicitation: options.elicitation ?? { form: false, url: false },
      answering: (_id: string, on: { questions: boolean; elicitation: boolean }) => {
        answering.push(on.elicitation);
      },
      models: options.models ?? (async () => []),
      ...(options.pageWaitMs === undefined ? {} : { pageWaitMs: options.pageWaitMs }),
      verbose: () => {},
    },
    {
      session: { id: "s1", cwd: "/p", projectDir: "/p", mode: "default", status: "idle" },
      modelInfo: { id: "m1", contextWindow: 0, vision: false, reasoning: false, effortLevels: [] },
      commands: [],
    } as never,
    (options.allowedModes ?? ["default"]) as never,
  );
  let seq = 1;
  function event(name: string, payload: Record<string, unknown>) {
    session.handle({
      event: name,
      payload: { sessionId: "s1", seq: seq++, time: 0, ...payload },
    } as never);
  }
  function request(id: string, turnId: string, agent?: typeof AGENT) {
    event("permission.requested", {
      turnId,
      request: {
        requestId: id,
        toolCallId: `call-${id}`,
        toolName: "Write",
        input: { file_path: "/p/x.sh", content: "x" },
        title: "Write a file",
        reason: "No rule allows it",
        suggestions: [],
        ...(agent === undefined ? {} : { agent }),
      },
    });
  }
  const answers = () =>
    calls
      .filter((c) => c.method === "permission.respond")
      .map((c) => [c.params.requestId, (c.params.response as { behavior: string }).behavior]);
  const finish = (turnId: string) =>
    event("turn.finished", {
      turnId,
      stopReason: "completed",
      finalText: null,
      error: null,
      durationMs: 1,
    });
  /** dawg's answers to questions and to servers' requests for input, by request id. */
  const replies = () =>
    calls
      .filter((c) => c.method === "question.respond" || c.method === "elicitation.respond")
      .map((c) => [
        c.params.requestId,
        c.method === "question.respond"
          ? (c.params.response as { outcome: string }).outcome
          : c.params.action,
      ]);
  return {
    session,
    event,
    request,
    answers,
    asked,
    finish,
    forms,
    answering,
    replies,
    calls,
    notified,
  };
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a card only the person answers (milestone 15, review)", () => {
  it.each([
    ["a job", {}],
    // Milestone 18: one that keeps a command running, which is theirs to approve.
    [
      "a job on an event",
      { cron: "", firstAt: 0, trigger: { kind: "command", command: "tail -F build.log" } },
    ],
  ])(
    "is never put to the editor, %s: it is refused at once, saying where the person can answer",
    async (_what, on) => {
      const t = setup(async () => "turn-editor");
      const prompting = t.session.prompt([{ type: "text", text: "Every morning, check it" }]);
      await tick();
      t.event("permission.requested", {
        turnId: "turn-editor",
        request: {
          requestId: "job-1",
          toolCallId: "call-job",
          toolName: "CronCreate",
          input: { cron: "0 9 * * *", prompt: "Check it.", durable: true },
          title: "Rex wants to run this every day at 09:00",
          reason: "Only you can make a job.",
          suggestions: [],
          onceOnly: true,
          dawgJob: {
            by: { dawgId: "d-7k2m9x4q", name: "Rex" },
            name: "Morning",
            cron: "0 9 * * *",
            schedule: "every day at 09:00",
            recurring: true,
            firstAt: 0,
            prompt: "Check it.",
            writtenOut: [],
            replaces: null,
            problems: {},
            ...on,
          },
        },
      });
      await tick();
      expect(t.asked).toEqual([]);
      const where =
        "Only the person can answer this, in the Dawg Code app or with `dawg dawgs chat` at a terminal.";
      expect(t.calls.filter((c) => c.method === "permission.respond").map((c) => c.params)).toEqual(
        [
          {
            sessionId: "s1",
            requestId: "job-1",
            response: { behavior: "deny", message: where, unasked: true },
          },
        ],
      );
      expect(JSON.stringify(t.notified)).toContain(where);
      t.finish("turn-editor");
      expect(await prompting).toEqual({ stopReason: "end_turn" });
    },
  );
});

describe("requests while an editor's prompt waits or runs", () => {
  it("refuses a self-started turn's requests while the prompt waits for that turn", async () => {
    let busy = true;
    const t = setup(async () =>
      busy ? new RpcError(ErrorCodes.SessionBusy, "A turn is running.") : "turn-editor",
    );
    t.event("session.status", { status: "working" });
    const prompting = t.session.prompt([{ type: "text", text: "hello" }]);
    await tick();
    t.request("self-1", "turn-self");
    t.request("self-agent", "turn-agent", AGENT);
    await tick();
    expect(t.asked).toEqual([]);
    expect(t.answers()).toEqual([
      ["self-1", "deny"],
      ["self-agent", "deny"],
    ]);

    // The self-started turn ends; the prompt's own turn starts, and its requests are asked.
    busy = false;
    t.event("session.status", { status: "idle" });
    await tick(150);
    t.request("mine", "turn-editor");
    t.request("other-turn", "turn-self");
    t.request("agent", "turn-agent", AGENT);
    await tick();
    expect(t.answers().slice(2)).toEqual(
      expect.arrayContaining([
        ["mine", "allow"],
        ["other-turn", "deny"],
        ["agent", "allow"],
      ]),
    );
    expect(t.asked).toHaveLength(2);
    t.finish("turn-editor");
    expect(await prompting).toEqual({ stopReason: "end_turn" });
  });

  it("asks about its own turn's request that comes before dawg names the turn", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = setup(async ({ request }) => {
      request("early", "turn-editor");
      await held;
      return "turn-editor";
    });
    const prompting = t.session.prompt([{ type: "text", text: "hello" }]);
    await tick();
    expect(t.asked).toEqual([]);
    release();
    await tick();
    expect(t.asked).toHaveLength(1);
    expect(t.answers()).toEqual([["early", "allow"]]);
    t.finish("turn-editor");
    expect(await prompting).toEqual({ stopReason: "end_turn" });
  });
});

describe("questions and forms while an editor's prompt waits or runs", () => {
  const forms = { form: true, url: true };
  const question = (t: ReturnType<typeof setup>, requestId: string, turnId: string) =>
    t.event("question.asked", {
      turnId,
      requestId,
      toolCallId: `call-${requestId}`,
      questions: [
        { question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
      ],
    });
  const serverAsks = (t: ReturnType<typeof setup>, requestId: string, turnId: string) =>
    t.event("elicitation.requested", {
      turnId,
      requestId,
      toolCallId: null,
      server: "forms",
      message: "Name?",
      mode: "form",
      fields: [
        {
          name: "name",
          title: null,
          description: null,
          required: true,
          type: "string",
          format: null,
          minLength: null,
          maxLength: null,
          default: null,
        },
      ],
      url: null,
    });

  it("asks nothing for a self-started turn while the prompt waits, then asks for its own", async () => {
    let busy = true;
    const t = setup(
      async () =>
        busy ? new RpcError(ErrorCodes.SessionBusy, "A turn is running.") : "turn-editor",
      {
        elicitation: forms,
        form: (params) => ({
          action: "accept",
          content: JSON.stringify(params).includes('"q1"') ? { q1: "B" } : { name: "Ada" },
        }),
      },
    );
    t.event("session.status", { status: "working" });
    const prompting = t.session.prompt([{ type: "text", text: "hello" }]);
    await tick();
    question(t, "q-self", "turn-self");
    serverAsks(t, "e-self", "turn-self");
    await tick();
    expect(t.forms).toEqual([]);
    expect(t.replies()).toEqual([
      ["q-self", "dismissed"],
      ["e-self", "decline"],
    ]);
    // The engine may ask this client only while the prompt starts or runs its own turn.
    expect(t.answering).toEqual([true, false]);

    busy = false;
    t.event("session.status", { status: "idle" });
    await tick(150);
    question(t, "q-mine", "turn-editor");
    serverAsks(t, "e-mine", "turn-editor");
    await tick();
    expect(t.forms).toHaveLength(2);
    expect(t.replies().slice(2)).toEqual(
      expect.arrayContaining([
        ["q-mine", "answered"],
        ["e-mine", "accept"],
      ]),
    );
    const answered = t.calls.find((c) => c.params.requestId === "q-mine");
    expect(answered?.params.response).toEqual({
      outcome: "answered",
      answers: [{ question: "Which?", selected: ["B"] }],
    });
    t.finish("turn-editor");
    expect(await prompting).toEqual({ stopReason: "end_turn" });
    expect(t.answering.at(-1)).toBe(false);
  });

  it("refuses for an editor without forms, and never turns the engine's asking on", async () => {
    const t = setup(async () => "turn-editor");
    const prompting = t.session.prompt([{ type: "text", text: "hello" }]);
    await tick();
    question(t, "q1", "turn-editor");
    serverAsks(t, "e1", "turn-editor");
    await tick();
    expect(t.forms).toEqual([]);
    expect(t.replies()).toEqual([
      ["q1", "dismissed"],
      ["e1", "decline"],
    ]);
    expect(t.answering).toEqual([]);
    t.finish("turn-editor");
    await prompting;
  });
});

describe("pages, subagents' forms and config options (round 7 follow-up review)", () => {
  /** A page the server refused a call until it is done (-32042). */
  const page = (
    t: ReturnType<typeof setup>,
    requestId: string,
    extra: Record<string, unknown> = {},
  ) =>
    t.event("elicitation.requested", {
      turnId: "turn-editor",
      requestId,
      toolCallId: null,
      server: "pages",
      message: "Connect your account.",
      mode: "url",
      fields: [],
      url: "https://example.com/connect",
      completion: true,
      serverCompletes: true,
      ...extra,
    });
  const resolved = (t: ReturnType<typeof setup>, requestId: string) =>
    t.event("request.resolved", {
      kind: "elicitation",
      turnId: "turn-editor",
      requestId,
      outcome: "answered",
      response: { action: "accept", content: null },
    });
  const completed = (t: ReturnType<typeof setup>) =>
    t.notified
      .filter((n) => n.method === "elicitation/complete")
      .map((n) => n.params.elicitationId);

  /** The editor opens every page at once, and answers the page form when the test says. */
  function opening() {
    const pending: { settle: (answer: unknown) => void; signal: AbortSignal | undefined }[] = [];
    const form = (params: Record<string, unknown>, signal: AbortSignal | undefined) =>
      params.mode === "url"
        ? { action: "accept" }
        : new Promise((settle) => {
            pending.push({ settle, signal });
          });
    return { pending, form };
  }

  it("asks the person whether they are done on a page, and takes that back if the server says so first", async () => {
    const editor = opening();
    const t = setup(async () => "turn-editor", {
      elicitation: { form: true, url: true },
      form: editor.form,
    });
    const prompting = t.session.prompt([{ type: "text", text: "go" }]);
    await tick();
    page(t, "p1");
    await tick();
    // The page, then a one-field form whose accept says the person is done there.
    expect(t.forms.map((f) => f.mode)).toEqual(["url", "form"]);
    expect(t.forms[1]).toMatchObject({
      message: expect.stringContaining("waits until you are done on the page"),
      requestedSchema: { properties: { done: { type: "boolean" } } },
    });
    expect(t.replies()).toEqual([]);
    editor.pending[0]?.settle({ action: "accept", content: { done: true } });
    await tick();
    expect(t.replies()).toEqual([["p1", "accept"]]);
    resolved(t, "p1");
    expect(completed(t)).toEqual(["p1"]);

    // The server says the page is done while its form is open: the form is taken back.
    page(t, "p2");
    await tick();
    expect(editor.pending).toHaveLength(2);
    resolved(t, "p2");
    await tick();
    expect(editor.pending[1]?.signal?.aborted).toBe(true);
    editor.pending[1]?.settle({ action: "decline" });
    await tick();
    expect(t.replies()).toEqual([["p1", "accept"]]);
    expect(completed(t)).toEqual(["p1", "p2"]);

    // Not done: the call is given up.
    page(t, "p3");
    await tick();
    editor.pending[2]?.settle({ action: "accept", content: { done: false } });
    await tick();
    expect(t.replies()).toEqual([
      ["p1", "accept"],
      ["p3", "decline"],
    ]);
    t.finish("turn-editor");
    await prompting;
  });

  it("asks about a page the server cannot say is done (no elicitationId) too, until cancel or close", async () => {
    const editor = opening();
    const t = setup(async () => "turn-editor", {
      elicitation: { form: true, url: true },
      form: editor.form,
      pageWaitMs: 50,
    });
    const prompting = t.session.prompt([{ type: "text", text: "go" }]);
    await tick();
    page(t, "p1", { serverCompletes: false });
    await tick();
    // The page, then the same one-field form as for a page the server named.
    expect(t.forms.map((f) => f.mode)).toEqual(["url", "form"]);
    expect(t.forms[1]).toMatchObject({
      message: expect.stringContaining("waits until you are done on the page"),
      requestedSchema: { properties: { done: { type: "boolean" } } },
    });
    // No server's word to wait for, and no time limit: the form stays until the person answers.
    await tick(150);
    expect(t.replies()).toEqual([]);
    expect(editor.pending[0]?.signal?.aborted).toBe(false);
    editor.pending[0]?.settle({ action: "accept", content: { done: true } });
    await tick();
    expect(t.replies()).toEqual([["p1", "accept"]]);
    resolved(t, "p1");
    expect(completed(t)).toEqual(["p1"]);

    // Only cancel (or close) takes the form back: the call is then given up.
    page(t, "p2", { serverCompletes: false });
    await tick(150);
    expect(editor.pending[1]?.signal?.aborted).toBe(false);
    t.session.cancel();
    await tick();
    expect(editor.pending[1]?.signal?.aborted).toBe(true);
    editor.pending[1]?.settle({ action: "accept", content: { done: true } });
    await tick();
    expect(t.replies()).toEqual([
      ["p1", "accept"],
      ["p2", "decline"],
    ]);
    t.finish("turn-editor");
    await prompting;
  });

  it("accepts at once a page the server cannot say is done in an editor without forms", async () => {
    const editor = opening();
    const t = setup(async () => "turn-editor", {
      elicitation: { form: false, url: true },
      form: editor.form,
    });
    const prompting = t.session.prompt([{ type: "text", text: "go" }]);
    await tick();
    page(t, "p1", { serverCompletes: false });
    await tick();
    expect(t.forms.map((f) => f.mode)).toEqual(["url"]);
    expect(t.replies()).toEqual([["p1", "accept"]]);
    resolved(t, "p1");
    expect(completed(t)).toEqual([]);
    t.finish("turn-editor");
    await prompting;
  });

  it("without forms, waits on the server for a while, then lets the engine call again", async () => {
    const editor = opening();
    const t = setup(async () => "turn-editor", {
      elicitation: { form: false, url: true },
      form: editor.form,
      pageWaitMs: 100,
    });
    const prompting = t.session.prompt([{ type: "text", text: "go" }]);
    await tick();
    page(t, "p1");
    await tick();
    expect(t.replies()).toEqual([]);
    await tick(150);
    expect(t.replies()).toEqual([["p1", "accept"]]);

    // The server's word comes first: nothing more to do, and the editor is told.
    page(t, "p2");
    await tick();
    resolved(t, "p2");
    await tick(150);
    expect(t.replies()).toEqual([["p1", "accept"]]);
    expect(completed(t)).toEqual(["p2"]);
    expect(t.forms.map((f) => f.mode)).toEqual(["url", "url"]);
    t.finish("turn-editor");
    await prompting;
  });

  it("takes a subagent's answer after the prompt's turn ended, and takes its form back on cancel", async () => {
    let turn = 0;
    const pending: { settle: (answer: unknown) => void; signal: AbortSignal | undefined }[] = [];
    const t = setup(async () => `turn-${++turn}`, {
      elicitation: { form: true, url: false },
      form: (_params, signal) =>
        new Promise((settle) => {
          pending.push({ settle, signal });
        }),
    });
    const ask = (requestId: string) =>
      t.event("elicitation.requested", {
        turnId: "turn-agent",
        requestId,
        toolCallId: "agent-call",
        server: "forms",
        message: "Name?",
        mode: "form",
        fields: [
          {
            name: "name",
            title: null,
            description: null,
            required: true,
            type: "string",
            format: null,
            minLength: null,
            maxLength: null,
            default: null,
          },
        ],
        url: null,
        agent: AGENT,
      });
    const first = t.session.prompt([{ type: "text", text: "start" }]);
    await tick();
    ask("e1");
    await tick();
    expect(t.forms).toHaveLength(1);
    t.finish("turn-1");
    expect(await first).toEqual({ stopReason: "end_turn" });
    // The subagent goes on, and its request with it: the answer still counts.
    expect(pending[0]?.signal?.aborted).toBe(false);
    pending[0]?.settle({ action: "accept", content: { name: "Ada" } });
    await tick();
    const accepted = t.calls.find((c) => c.params.requestId === "e1");
    expect(accepted?.params).toMatchObject({ action: "accept", content: { name: "Ada" } });

    const second = t.session.prompt([{ type: "text", text: "again" }]);
    await tick();
    ask("e2");
    await tick();
    t.session.cancel();
    await tick();
    expect(pending[1]?.signal?.aborted).toBe(true);
    pending[1]?.settle({ action: "accept", content: { name: "Late" } });
    await tick();
    expect(t.replies().at(-1)).toEqual(["e2", "decline"]);
    t.finish("turn-2");
    expect(await second).toEqual({ stopReason: "cancelled" });
  });

  it("sends the options when the editor's own change fails while dawg changed one meanwhile", async () => {
    let listModels: (models: { id: string; contextWindow: number; vision: boolean }[]) => void =
      () => {};
    const t = setup(async () => "turn-editor", {
      models: () =>
        new Promise((resolve) => {
          listModels = resolve;
        }),
      refuse: (method) =>
        method === "session.setModel"
          ? new RpcError(ErrorCodes.SessionBusy, "A turn is running.")
          : null,
      allowedModes: ["default", "acceptEdits", "plan"],
    });
    const updated = (mode: string) =>
      t.event("session.updated", {
        title: null,
        mode,
        model: "m1",
        modelInfo: {
          id: "m1",
          contextWindow: 0,
          vision: false,
          reasoning: false,
          effortLevels: [],
        },
        effort: null,
        archived: false,
        additionalDirectories: [],
        changed: ["mode"],
      });
    const configUpdates = () =>
      t.notified
        .map((n) => n.params.update as { sessionUpdate: string; configOptions?: unknown[] })
        .filter((u) => u?.sessionUpdate === "config_option_update");
    const setting = t.session.setConfigOption("model", "m2").catch((error: unknown) => error);
    await tick();
    // An approved plan (or auto mode turning off) moves the mode while the set is on its way.
    updated("acceptEdits");
    await tick();
    expect(configUpdates()).toEqual([]);
    listModels([
      { id: "m1", contextWindow: 0, vision: false },
      { id: "m2", contextWindow: 0, vision: false },
    ]);
    expect(await setting).toMatchObject({ code: -32600 });
    expect(configUpdates()).toHaveLength(1);
    expect(JSON.stringify(configUpdates()[0])).toContain('"currentValue":"acceptEdits"');

    // A change that succeeds carries the state in its answer: no update.
    const ok = t.session.setConfigOption("mode", "plan");
    // The engine's event comes before its answer.
    updated("plan");
    await ok;
    await tick();
    expect(configUpdates()).toHaveLength(1);
  });
});

describe("plans, compactions and terminals (round 8)", () => {
  const updates = (t: ReturnType<typeof setup>) =>
    t.notified
      .filter((n) => n.method === "session/update")
      .map((n) => n.params.update as Record<string, unknown>);
  const tasks = [
    { content: "Read the code", status: "completed" },
    { content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" },
  ];

  it("sends the task list as `plan` to an editor that does not take plans by id", async () => {
    const t = setup(async () => "turn-1");
    t.event("tasks.updated", { tasks });
    await tick(5);
    expect(updates(t)).toEqual([
      {
        sessionUpdate: "plan",
        entries: [
          { content: "Read the code", priority: "medium", status: "completed" },
          { content: "Fixing the bug", priority: "medium", status: "in_progress" },
        ],
      },
    ]);
  });

  it("sends it as `plan_update` (and `plan_removed` once empty) to one that does", async () => {
    const t = setup(async () => "turn-1", { plans: true });
    t.event("tasks.updated", { tasks });
    t.event("tasks.updated", { tasks: [] });
    await tick(5);
    expect(updates(t)).toEqual([
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "tasks",
          entries: [
            { content: "Read the code", priority: "medium", status: "completed" },
            { content: "Fixing the bug", priority: "medium", status: "in_progress" },
          ],
        },
      },
      { sessionUpdate: "plan_removed", planId: "tasks" },
    ]);
  });

  const started = {
    compactionId: "c1",
    turnId: null,
    contextUsed: 900,
    contextWindow: 1000,
    focus: null,
  };
  const finished = {
    compactionId: "c1",
    outcome: "completed",
    summary: "We fixed the bug.",
    contextBefore: 9000,
    contextAfter: 1200,
    error: null,
  };

  it("tells an editor that takes compactions how one went, under its id", async () => {
    const t = setup(async () => "turn-1", { compaction: true });
    t.event("compaction.started", { ...started, trigger: "manual" });
    t.event("compaction.finished", finished);
    t.event("compaction.started", { ...started, compactionId: "c2", trigger: "auto" });
    t.event("compaction.finished", {
      ...finished,
      compactionId: "c2",
      outcome: "failed",
      summary: null,
      contextAfter: null,
      error: { code: "model_error", message: "The model did not answer." },
    });
    t.event("compaction.started", { ...started, compactionId: "c3", trigger: "manual" });
    t.event("compaction.finished", {
      ...finished,
      compactionId: "c3",
      outcome: "interrupted",
      summary: null,
      contextAfter: null,
    });
    await tick(5);
    expect(updates(t)).toEqual([
      { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "completed",
        summary: [{ type: "text", text: "We fixed the bug." }],
      },
      { sessionUpdate: "compaction_update", compactionId: "c2", status: "in_progress" },
      {
        sessionUpdate: "compaction_update",
        compactionId: "c2",
        status: "failed",
        error: "The model did not answer.",
      },
      { sessionUpdate: "compaction_update", compactionId: "c3", status: "in_progress" },
      { sessionUpdate: "compaction_update", compactionId: "c3", status: "cancelled" },
    ]);
  });

  it("tells any other editor in lines of dawg's own, never as a tool call", async () => {
    const t = setup(async () => "turn-1");
    t.event("compaction.started", { ...started, trigger: "auto" });
    t.event("compaction.finished", finished);
    await tick(5);
    expect(updates(t)).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "compaction-c1-started",
        content: {
          type: "text",
          text: "Compacting the conversation (the context is nearly full)...",
        },
      },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "compaction-c1-finished",
        content: {
          type: "text",
          text: "Compacted the conversation: its context went from 9,000 tokens to 1,200 tokens.",
        },
      },
    ]);
  });

  it("shows a command's terminal in its call while it runs and once it ended", async () => {
    const t = setup(async () => "turn-1");
    t.event("tool.started", {
      turnId: "turn-1",
      toolCallId: "call-1",
      toolName: "Bash",
      input: { command: "npm test" },
      title: "npm test",
    });
    t.session.showTerminal("call-1", "term-1");
    t.event("tool.finished", {
      turnId: "turn-1",
      toolCallId: "call-1",
      outcome: "success",
      content: [{ type: "text", text: "ok" }],
      display: {
        kind: "command",
        command: "npm test",
        cwd: "/p",
        exitCode: 1,
        durationMs: 5,
        timedOut: false,
        interrupted: false,
        backgroundTaskId: null,
        outputPath: null,
        output: "1 failed",
        notes: [],
      },
      durationMs: 5,
    });
    await tick(5);
    const [, running, done] = updates(t);
    expect(running).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "in_progress",
      content: [{ type: "terminal", terminalId: "term-1" }],
    });
    expect(done?.content).toEqual([
      { type: "terminal", terminalId: "term-1" },
      expect.objectContaining({ type: "content" }),
    ]);
    // dawg's notes come after the terminal, without the output the terminal already shows.
    expect(JSON.stringify(done?.content)).not.toContain("```");
  });
});
