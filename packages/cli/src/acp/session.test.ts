/**
 * Whose requests reach the editor: only those of the turn the editor's prompt started (and its
 * subagents' while that turn runs), never a turn dawg started by itself, even while the prompt
 * waits for that turn to end. Against a pretend engine client and editor.
 */
import { ErrorCodes, RpcError } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { AcpSession } from "./session.ts";

const AGENT = { agentId: "agent-1", sessionId: "s2", agentType: "Explore", description: "look" };

/** `startTurn` answers session.prompt: the turn's id, or a SessionBusy error to throw. */
function setup(startTurn: (t: { request: typeof request }) => Promise<string | RpcError>) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    async request(method: string, params: Record<string, unknown>) {
      calls.push({ method, params });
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
  const editor = {
    async request(_method: string, params: unknown) {
      asked.push(params);
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    },
    async notify() {},
  };
  const session = new AcpSession(
    {
      client: client as never,
      acp: editor as never,
      notices: false,
      images: false,
      verbose: () => {},
    },
    {
      session: { id: "s1", cwd: "/p", projectDir: "/p", mode: "default", status: "idle" },
      commands: [],
    } as never,
    ["default"],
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
  return { session, event, request, answers, asked, finish };
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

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
