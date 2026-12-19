/**
 * Phase 6, milestone 12: runs with nobody there, whole, against the scripted model. A message sent
 * to a dawg becomes a run the runner holds, with no client connected, and a report line; its asks
 * wait in its own transcript, and are answered or refused on time.
 */
import { appendFile, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { askIn, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const userTexts = (body: { messages: { role: string; content: unknown }[] } | undefined) =>
  JSON.stringify(body?.messages.filter((m) => m.role === "user") ?? []);

/**
 * Every test runs twice: with the sandbox as this machine has it, and with none, as on a Linux CI
 * runner, where a confined dawg's tools and commands do not run.
 */
describe.each([
  { sandbox: true, where: "with the sandbox" },
  { sandbox: false, where: "where the sandbox cannot run" },
])("$where", ({ sandbox }) => {
  describe("a message sent to a dawg", () => {
    it("becomes a run the runner holds, and a report line, with no client connected", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      h.mock.addReplies(text("Two packages have updates."));
      const sent = await h.engine.runner.send(rex, "Check the dependencies for updates.");
      expect(sent).toMatchObject({ status: "queued", run: { cause: "send", from: null } });

      const line = await reportOf(h, rex, sent.runId);
      expect(line.report).toMatchObject({
        outcome: "finished",
        limit: null,
        answer: "Two packages have updates.",
        unanswered: [],
      });
      expect(line.startedAt).not.toBeNull();
      expect(line.asked).toBe("Check the dependencies for updates.");

      // The run is a session of the dawg's own, in its runs, opened by no connection.
      const sessionId = line.sessionId as string;
      expect(await readdir(h.of(rex, "runs"))).toContain(`${sessionId}.jsonl`);
      expect(h.engine.get(sessionId)).toBeUndefined();
      const started = h.ofType(sessionId, "turn.started")[0] as LoggedEvent;
      expect(started.payload.dawgRun).toEqual({ cause: "send", from: null });
      // Its prompt comes after dawg-code's note that it is not the person's word.
      const [body] = h.bodies();
      const said = userTexts(body);
      expect(said).toContain("it is not the person talking to you now");
      expect(said.indexOf("not the person talking")).toBeLessThan(
        said.indexOf("Check the dependencies for updates."),
      );

      // The report is one line, private to the person, and the message has left the inbox.
      expect((await stat(h.of(rex, "activity.jsonl"))).mode & 0o777).toBe(0o600);
      // The message leaves the inbox just after its report is written.
      const left = async () =>
        (await readdir(h.of(rex, "inbox"))).filter((name) => name.endsWith(".json"));
      await vi.waitFor(async () => expect(await left()).toEqual([]));
      // Its work log says what it was sent and how it ended.
      const logs = await readdir(h.of(rex, "memory", "log"));
      const log = await readFile(h.of(rex, "memory", "log", logs[0] as string), "utf8");
      expect(log).toContain(RUNS.logTitle);
      expect(log).toContain("> Check the dependencies for updates.");

      // dawg.runs lists it, ended, with its report.
      const [listed] = await h.engine.runner.runs(rex);
      expect(listed).toMatchObject({ runId: sent.runId, status: "ended", sessionId });
    });

    it("reads nothing its message mentions: its words are not the person's", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      const secret = path.join(h.home, "secret.txt");
      await import("node:fs/promises").then((fs) => fs.writeFile(secret, "the secret"));
      h.mock.addReplies(text("Done."));
      const sent = await h.engine.runner.send(rex, `Summarise @${secret} please.`);
      await reportOf(h, rex, sent.runId);
      expect(JSON.stringify(h.bodies())).not.toContain("the secret");
    });
  });

  describe("an ask in a run", () => {
    it("waits for the person in the run's transcript, is answered, and the run goes on", async () => {
      h = await startRuns({ sandbox });
      const rex = await h.make();
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
        text("Wrote it."),
      );
      const sent = await h.engine.runner.send(rex, "Write out.md in the project.");
      const waiting = await runBecomes(
        h.engine,
        rex,
        sent.runId,
        (run) => run.status === "waiting",
      );
      const sessionId = waiting.sessionId as string;
      const asked = await askIn(h, sessionId);
      const request = (asked.payload as unknown as { request: PermissionRequest }).request;
      // The card is the dawg's own, in its run: no teammate asks.
      expect(request.askedBy).toBeUndefined();
      // The roster says the dawg needs the person.
      const { dawgs } = await h.engine.dawgs.list();
      expect(dawgs[0]).toMatchObject({ state: "needs-you" });

      // Whoever answers does it by the run's session, which the runner holds.
      const held = h.engine.runner.session(sessionId);
      held?.respondPermission(request.requestId, { behavior: "allow", scope: "once" });
      const line = await reportOf(h, rex, sent.runId);
      expect(line.report).toMatchObject({
        outcome: "finished",
        answer: "Wrote it.",
        unanswered: [],
      });
    });

    it("is refused on time when nobody answers, and the report says what was asked", async () => {
      h = await startRuns({ waitMs: 200, sandbox });
      const rex = await h.make();
      h.mock.addReplies(
        toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
        text("Could not write it."),
      );
      const sent = await h.engine.runner.send(rex, "Write out.md in the project.");
      const line = await reportOf(h, rex, sent.runId);
      expect(line.report.outcome).toBe("needs-you");
      expect(line.report.answer).toBe("Could not write it.");
      expect(line.report.unanswered).toHaveLength(1);
      expect(line.report.unanswered[0]).toContain("out.md");
      // The model was told nobody answered, and went on.
      const result = h
        .ofType(line.sessionId as string, "tool.finished")
        .map((e) => JSON.stringify(e.payload))
        .join("\n");
      expect(result).toContain("nobody answered it within");
    });
  });
});

describe("a run whose report is written before its message leaves the inbox", () => {
  it("is listed once, as ended: what a crash between the two leaves", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(text("First."), text("Never said."));
    const first = await h.engine.runner.send(rex, "One.");
    const line = await reportOf(h, rex, first.runId);
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    const second = await h.engine.runner.send(rex, "Two.");
    await appendFile(
      h.of(rex, "activity.jsonl"),
      `${JSON.stringify({ ...line, runId: second.runId, asked: "Two." })}\n`,
    );
    const runs = await h.engine.runner.runs(rex);
    expect(runs.filter(({ runId }) => runId === second.runId)).toMatchObject([
      { status: "ended", report: { outcome: "finished" } },
    ]);
  });
});
