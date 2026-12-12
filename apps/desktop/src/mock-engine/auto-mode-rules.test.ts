/**
 * Round 8: auto mode's rules in the mock engine (auto-mode-rules.ts), through the protocol as a
 * window sees them: the lists with each rule's source, the problems, a project's `autoMode` named
 * as not used, and the review when asked for.
 */
import {
  AutoModeCritiqueResultSchema,
  AutoModeInspectResultSchema,
  ErrorCodes,
} from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { AUTO_MODE_REFUSAL } from "./auto-mode.ts";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const TALLY = `${HOME}/code/tally`;

describe("auto mode's rules", () => {
  it("answers with the lists, their sources and the project's unused autoMode", async () => {
    h = harness();
    const peer = await h.connect();
    const result = await peer.request("autoMode.inspect", { projectDir: TALLY });
    expect(AutoModeInspectResultSchema.safeParse(result).success).toBe(true);
    expect(result.lists.allow.defaults).toBe("spliced");
    expect(result.lists.allow.rules[0]).toMatchObject({
      from: "own",
      path: `${HOME}/.dawg/settings.json`,
    });
    expect(result.lists.soft_deny.defaults).toBe("kept");
    expect(result.files.map((f) => f.origin)).toEqual(["dawg", "claude"]);
    expect(result.ignored).toEqual([
      { path: `${TALLY}/.claude/settings.json`, reason: expect.stringMatching(/a project cannot/) },
    ]);
    // Without a project, no project file is named.
    expect((await peer.request("autoMode.inspect", { projectDir: null })).ignored).toEqual([]);
  });

  it("reviews the person's entries when asked", async () => {
    h = harness();
    const peer = await h.connect();
    const review = await peer.request("autoMode.critique", {});
    expect(AutoModeCritiqueResultSchema.safeParse(review).success).toBe(true);
    expect(review).toMatchObject({ kind: "reviewed", sent: 2 });
  });

  it("round 9: names the model asked for the check", async () => {
    h = harness();
    const peer = await h.connect();
    const result = await peer.request("autoMode.inspect", { projectDir: TALLY });
    expect(result.model).toEqual({
      asked: "claude-sonnet-4-6",
      from: `${HOME}/.claude/settings.json`,
    });
  });

  it("round 9: a later review waits until it is stopped, and stopping ends it", async () => {
    h = harness();
    const peer = await h.connect();
    expect(await peer.request("autoMode.critique", {})).toMatchObject({ kind: "reviewed" });
    const stop = new AbortController();
    const second = peer.client.request("autoMode.critique", {}, { signal: stop.signal });
    let settled = false;
    second.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    stop.abort();
    await expect(second).rejects.toMatchObject({ code: ErrorCodes.RequestCancelled });
  });
});

describe("auto mode refused without a sandbox (round 9)", () => {
  const NOTES = `${HOME}/code/notes-cli`;

  it("in notes-cli: choosing it and asking for it at the start are both refused, with why", async () => {
    h = harness();
    const peer = await h.connect();
    const snapshot = await peer.request("session.create", { cwd: NOTES });
    const id = snapshot.session.id;
    const refused = await peer
      .request("session.setMode", { sessionId: id, mode: "auto" })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({
      code: ErrorCodes.InvalidState,
      message: AUTO_MODE_REFUSAL,
    });
    const created = await peer
      .request("session.create", { cwd: NOTES, mode: "auto" })
      .catch((error: unknown) => error);
    expect(created).toMatchObject({ code: ErrorCodes.InvalidState });
    // The session keeps its mode, and other modes are fine.
    expect(await peer.request("session.setMode", { sessionId: id, mode: "plan" })).toEqual({
      mode: "plan",
    });
  });

  it("every other project takes it", async () => {
    h = harness();
    const peer = await h.connect();
    const snapshot = await peer.request("session.create", { cwd: TALLY });
    expect(
      await peer.request("session.setMode", { sessionId: snapshot.session.id, mode: "auto" }),
    ).toEqual({ mode: "auto" });
  });
});
