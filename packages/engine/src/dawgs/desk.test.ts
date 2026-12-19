/**
 * Phase 6, milestone 19: the dawgs read with no engine: what each is doing, from what other
 * processes leave on disk, as the app's roster would show it once it looks.
 */
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { askIn, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { DawgDesk } from "./desk.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

describe("a dawg's state from its files", () => {
  it("is resting, finished, paused, or needs-you while a closed chat or a run waits", async () => {
    h = await startRuns({ sandbox: false });
    const rex = await h.make();
    const desk = new DawgDesk({ dataRoot: h.storeRoot });
    const state = async () => {
      const [dawg] = (await desk.roster()).dawgs;
      return [dawg?.state, dawg?.stateDetail];
    };
    const outside = () =>
      toolCall("Write", { file_path: path.join(h.project, "o.md"), content: "" });
    expect(await state()).toEqual(["resting", null]);

    h.mock.addReplies(text("Done."));
    const sent = await h.engine.runner.send(rex, "Say done.");
    await reportOf(h, rex, sent.runId);
    expect(await state()).toEqual(["finished", "A report to read"]);
    await desk.reads.mark(rex, [sent.runId]);
    expect(await state()).toEqual(["resting", null]);

    // A run that waits on the person, held by this very process or by none.
    h.mock.addReplies(outside(), text("No."));
    const asks = await h.engine.runner.send(rex, "Write it.");
    const waiting = await runBecomes(h.engine, rex, asks.runId, (run) => run.status === "waiting");
    await vi.waitFor(async () => expect(await state()).toEqual(["needs-you", "allow something"]));
    expect((await desk.runs(rex))[0]).toMatchObject({
      runId: asks.runId,
      status: "waiting",
      sessionId: waiting.sessionId,
    });
    const { payload } = await askIn(h, waiting.sessionId as string);
    const { requestId } = payload.request as { requestId: string };
    h.engine.runner
      .session(waiting.sessionId as string)
      ?.respondPermission(requestId, { behavior: "deny", message: "No." });
    await reportOf(h, rex, asks.runId);
    await desk.reads.mark(rex, [asks.runId]);
    await desk.store.update(rex, { paused: true });
    expect(await state()).toEqual(["paused", null]);

    // A chat let go while it waited: paused or not, it needs the person.
    h.mock.addReplies(outside());
    const chat = await h.engine.chats.open(rex, MAIN, {
      capabilities: { permissionPrompts: true },
    });
    void chat.run(say("Write it")).catch(() => {});
    await askIn(h, chat.id);
    await chat.close();
    expect(await state()).toEqual(["needs-you", "allow something"]);
    expect((await h.engine.dawgs.list()).dawgs[0]).toMatchObject({
      state: "needs-you",
      stateDetail: "allow something",
    });
  });
});

describe("a run's files", () => {
  it("are followed as they are written, and never through a link or a name that leads out", async () => {
    h = await startRuns({ sandbox: false });
    const rex = await h.make();
    const desk = new DawgDesk({ dataRoot: h.storeRoot });
    h.mock.addReplies(text("Done."));
    const sent = await h.engine.runner.send(rex, "Say done.");
    const line = await reportOf(h, rex, sent.runId);
    const sessionId = line.sessionId as string;
    const events = desk.runEvents(rex, sessionId);
    const names = (await events.look()).map(({ event }) => event);
    expect(names).toEqual(expect.arrayContaining(["turn.started", "turn.finished"]));
    expect(await events.look()).toEqual([]);

    // Elsewhere, what another file holds is not read as a run's.
    const secret = path.join(h.root, "secret");
    await mkdir(secret);
    await writeFile(path.join(secret, "events.jsonl"), '{"event":"stolen","payload":{}}\n');
    await symlink(secret, h.of(rex, "runs", "linked"));
    await symlink(path.join(secret, "events.jsonl"), h.of(rex, "runs", "file.jsonl"));
    for (const id of ["linked", "../../../../secret", "../chats"]) {
      expect(await desk.runEvents(rex, id).look(), id).toEqual([]);
    }
    expect(await desk.transcript(rex, "file")).toEqual({ kind: "unreadable" });
    expect(await desk.transcript(rex, "../../../../secret/events")).toEqual({ kind: "missing" });
    expect(await desk.transcript(rex, sessionId)).toMatchObject({ kind: "ok", cut: false });
  });
});
