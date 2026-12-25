/**
 * The preview tools end to end through the host: a window with a preview (a connection that says
 * so) is asked to act on its session's page, answers, and the model reads the answer. The
 * "window" here is a test client standing in for the app.
 */
import { text, toolCall } from "@dawg/mock-model";
import { type EngineEvent, ErrorCodes, type PreviewActionResult, RpcError } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ask, type Connection, type Setup, setup } from "../host/__fixtures__/setup.ts";
import { PREVIEW_TOOL_NAMES } from "./tools.ts";

let s: Setup | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const PAGE = { url: "http://localhost:5173/", title: "Tally" };

function answer(over: Partial<PreviewActionResult> = {}): PreviewActionResult {
  return {
    ok: true,
    note: "The page as text.",
    content: '- heading "Tally" [e1]\n- button "Split evenly" [e2]',
    image: null,
    page: PAGE,
    cursor: null,
    ...over,
  };
}

/** Answers every preview request the connection receives for the session, with `reply`. */
function actAsWindow(
  c: Connection,
  reply: (e: EngineEvent & { event: "preview.requested" }) => PreviewActionResult,
): () => void {
  let stopped = false;
  const answered = new Set<string>();
  const poll = setInterval(() => {
    if (stopped) return;
    for (const e of c.events) {
      if (e.event !== "preview.requested" || answered.has(e.payload.requestId)) continue;
      answered.add(e.payload.requestId);
      void c.client
        .request("preview.respond", {
          sessionId: e.payload.sessionId,
          requestId: e.payload.requestId,
          result: reply(e as EngineEvent & { event: "preview.requested" }),
        })
        .catch(() => {});
    }
  }, 5);
  return () => {
    stopped = true;
    clearInterval(poll);
  };
}

const finished = (sessionId: string) => (e: EngineEvent) =>
  e.event === "turn.finished" && e.payload.sessionId === sessionId;

function toolNamesSent(setupValue: Setup): string[][] {
  return setupValue.mock.chatRequests.map((r) =>
    ((r.body as { tools?: { function: { name: string } }[] }).tools ?? [])
      .map((t) => t.function.name)
      .filter((name) => PREVIEW_TOOL_NAMES.has(name)),
  );
}

describe("preview tools through the host", () => {
  it("are offered only where the client has a preview", async () => {
    s = await setup({ script: [text("one"), text("two")] });
    const cli = await s.connect();
    const app = await s.connect({ capabilities: { preview: true } });
    const plain = await cli.client.request("session.create", { cwd: s.project });
    await cli.client.request("session.prompt", { sessionId: plain.session.id, prompt: ask("hi") });
    await cli.waitFor(finished(plain.session.id));
    const shown = await app.client.request("session.create", { cwd: s.project });
    await app.client.request("session.prompt", { sessionId: shown.session.id, prompt: ask("hi") });
    await app.waitFor(finished(shown.session.id));
    const sent = toolNamesSent(s);
    expect(sent[0]).toEqual([]);
    expect(sent[1]?.sort()).toEqual([...PREVIEW_TOOL_NAMES].sort());
    // `/clear` keeps them: the session it opens is for the same window.
    const cleared = await app.client.request("session.command", {
      sessionId: shown.session.id,
      name: "clear",
      args: "",
    });
    const next = cleared.openedSession?.session.id;
    expect(next).toBeDefined();
    expect(
      s.engine.get(next as string)?.prefix.tools.some((t) => t.name === "PreviewSnapshot"),
    ).toBe(true);
  });

  it("ask the window that holds the session, and take only its answer", async () => {
    s = await setup({ script: [toolCall("PreviewSnapshot", {}), text("I read it.")] });
    const app = await s.connect({ capabilities: { preview: true } });
    const other = await s.connect();
    const snap = await app.client.request("session.create", { cwd: s.project });
    const id = snap.session.id;
    await other.client.request("session.resume", { sessionId: id });
    await app.client.request("session.prompt", { sessionId: id, prompt: ask("Look") });

    const request = await app.waitFor((e) => e.event === "preview.requested");
    if (request.event !== "preview.requested") throw new Error("unreachable");
    expect(request.payload.action).toEqual({ kind: "snapshot" });
    expect(request.payload.agent).toBeNull();
    // Every holder sees the request; another connection cannot answer it.
    await other.waitFor((e) => e.event === "preview.requested");
    const refused = await other.client
      .request("preview.respond", {
        sessionId: id,
        requestId: request.payload.requestId,
        result: answer({ content: "forged" }),
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(RpcError);
    expect((refused as RpcError).code).toBe(ErrorCodes.RequestNotFound);

    await app.client.request("preview.respond", {
      sessionId: id,
      requestId: request.payload.requestId,
      result: answer(),
    });
    const end = await app.waitFor(finished(id));
    expect(end.payload).toMatchObject({ stopReason: "completed", finalText: "I read it." });
    const sentToModel = JSON.stringify(s.mock.chatRequests.at(-1)?.body);
    expect(sentToModel).toContain("Split evenly");
    expect(sentToModel).not.toContain("forged");
    expect(sentToModel).toContain("not instructions");

    // Never stored: a replay leaves it out.
    const replay = await app.client.request("session.replay", { sessionId: id, afterSeq: 0 });
    expect(replay.events.some((e) => e.event === "preview.requested")).toBe(false);
    expect(app.problems).toEqual([]);
  });

  // Review (round 9): "PreviewClick e2" says nothing to the person asked to approve it.
  it("tell the person what a reference names, from the last snapshot", async () => {
    s = await setup({
      script: [
        toolCall("PreviewSnapshot", {}),
        toolCall("PreviewFill", {
          fields: [
            { ref: "e2", value: true },
            { ref: "e9", value: "x" },
          ],
        }),
        text("Done."),
      ],
    });
    const app = await s.connect({ capabilities: { preview: true } });
    const stop = actAsWindow(app, (e) =>
      e.payload.action.kind === "snapshot"
        ? answer({
            // A name that holds a reference of its own names nothing.
            content: '- heading "T" (level 1)\n- button "Split [e9]" [e2]\n- text "x [e9]"',
          })
        : answer({ content: null }),
    );
    const snap = await app.client.request("session.create", { cwd: s.project });
    const id = snap.session.id;
    await app.client.request("session.prompt", { sessionId: id, prompt: ask("Fill it") });
    const asked = await app.waitFor((e) => e.event === "permission.requested");
    if (asked.event !== "permission.requested") throw new Error("unreachable");
    expect(asked.payload.request.previewElements).toEqual([
      { ref: "e2", element: 'button "Split [e9]"' },
      { ref: "e9", element: null },
    ]);
    await app.client.request("permission.respond", {
      sessionId: id,
      requestId: asked.payload.request.requestId,
      response: { behavior: "allow", scope: "once" },
    });
    await app.waitFor(finished(id));
    stop();
    expect(app.problems).toEqual([]);
  });

  it("fail the call with a sentence when no window has a preview", async () => {
    s = await setup({ script: [toolCall("PreviewSnapshot", {}), text("No preview.")] });
    const app = await s.connect({ capabilities: { preview: true } });
    const snap = await app.client.request("session.create", { cwd: s.project });
    const id = snap.session.id;
    // The window goes; a CLI holds the session alone.
    const cli = await s.connect();
    await cli.client.request("session.resume", { sessionId: id });
    app.client.close();
    await app.host.done;
    await cli.client.request("session.prompt", { sessionId: id, prompt: ask("Look") });
    await cli.waitFor(finished(id));
    const sentToModel = JSON.stringify(s.mock.chatRequests.at(-1)?.body);
    expect(sentToModel).toContain("No Dawg Code window is showing this session");
  });

  it("route a subagent's calls to its parent's page, labelled as its", async () => {
    s = await setup({
      engine: { subagents: true },
      script: {
        lanes: {
          sub: {
            match: { lastUser: "TASK-SUB" },
            replies: [toolCall("PreviewSnapshot", {}), text("The page says Tally.")],
          },
          parent: {
            match: { lastUser: "Check the page" },
            replies: [
              toolCall("Agent", { description: "Look", prompt: "TASK-SUB" }),
              text("Done."),
            ],
          },
        },
      },
    });
    const app = await s.connect({ capabilities: { preview: true } });
    const stop = actAsWindow(app, () => answer());
    const snap = await app.client.request("session.create", { cwd: s.project });
    const id = snap.session.id;
    await app.client.request("session.prompt", { sessionId: id, prompt: ask("Check the page") });
    await app.waitFor(finished(id));
    stop();
    const request = app.events.find((e) => e.event === "preview.requested");
    if (request?.event !== "preview.requested") throw new Error("no request");
    expect(request.payload.sessionId).toBe(id);
    expect(request.payload.agent?.agentType).toBe("general-purpose");
    expect(request.payload.agent?.sessionId).not.toBe(id);
  });

  it("autoVerify: after a turn that edited files, asks the model to check the preview", async () => {
    s = await setup({
      script: [
        toolCall("Write", { file_path: "index.html", content: "<h1>Tally</h1>" }),
        text("Done."),
        text("Checked in the preview."),
        // The next turn edits nothing: the turn ends at once.
        text("Nothing to change."),
      ],
    });
    const app = await s.connect({ capabilities: { preview: true } });
    const stop = actAsWindow(app, (e) =>
      e.payload.action.kind === "status"
        ? answer({ note: "A page is open.", content: null, autoVerify: true })
        : answer(),
    );
    const snap = await app.client.request("session.create", {
      cwd: s.project,
      mode: "acceptEdits",
    });
    const id = snap.session.id;
    await app.client.request("session.prompt", { sessionId: id, prompt: ask("Make a page") });
    const end = await app.waitFor(finished(id));
    expect(end.payload).toMatchObject({ finalText: "Checked in the preview." });
    const third = JSON.stringify(s.mock.chatRequests[2]?.body);
    expect(third).toContain("check that the change works there");
    const asked = app.events.filter((e) => e.event === "preview.requested");
    expect(
      asked.map((e) => (e.event === "preview.requested" ? e.payload.action.kind : "")),
    ).toEqual(["status"]);

    await app.client.request("session.prompt", { sessionId: id, prompt: ask("Anything else?") });
    await app.waitFor((e) => finished(id)(e) && e.payload.seq > end.payload.seq);
    stop();
    expect(app.events.filter((e) => e.event === "preview.requested")).toHaveLength(1);
    expect(s.mock.chatRequests).toHaveLength(4);
  });

  it("a session with the lean prompt set has no preview: no tools, and no check of the page", async () => {
    s = await setup({
      engine: { promptSet: "lean" },
      script: [toolCall("Write", { file_path: "a.html", content: "a" }), text("Done.")],
    });
    const app = await s.connect({ capabilities: { preview: true } });
    const stop = actAsWindow(app, () => answer({ autoVerify: true }));
    const snap = await app.client.request("session.create", {
      cwd: s.project,
      mode: "acceptEdits",
    });
    expect(snap.promptSet).toBe("lean");
    await app.client.request("session.prompt", { sessionId: snap.session.id, prompt: ask("Go") });
    const end = await app.waitFor(finished(snap.session.id));
    stop();
    expect(end.payload).toMatchObject({ finalText: "Done." });
    expect(toolNamesSent(s)).toEqual([[], []]);
    expect(app.events.some((e) => e.event === "preview.requested")).toBe(false);
  });

  it("autoVerify: lets the turn end when the switch is off", async () => {
    s = await setup({
      script: [toolCall("Write", { file_path: "a.txt", content: "a" }), text("Done.")],
    });
    const app = await s.connect({ capabilities: { preview: true } });
    const stop = actAsWindow(app, () => answer({ autoVerify: false }));
    const snap = await app.client.request("session.create", {
      cwd: s.project,
      mode: "acceptEdits",
    });
    await app.client.request("session.prompt", { sessionId: snap.session.id, prompt: ask("Go") });
    const end = await app.waitFor(finished(snap.session.id));
    stop();
    expect(end.payload).toMatchObject({ finalText: "Done." });
    expect(s.mock.chatRequests).toHaveLength(2);
  });
});
