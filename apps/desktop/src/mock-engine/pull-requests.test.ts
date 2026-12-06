/**
 * A session's pull request in the mock engine (pull-requests.ts): always outside a repository,
 * looked up on the first watch and published once, so the header shows nothing in other specs.
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { checkConformance } from "./conformance.ts";
import { all, type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("pull requests in the mock engine", () => {
  it("answers outside a repository, publishing once on the first watch", async () => {
    h = harness();
    const peer = await h.connect();
    const { session } = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
    const id = session.id;

    const before = await peer.request("pullRequest.watch", { sessionId: id, watching: false });
    expect(before.status.checkedAt).toBeNull();
    expect(all(peer.of(id), "pullRequest.updated")).toHaveLength(0);

    const watched = await peer.request("pullRequest.watch", { sessionId: id, watching: true });
    expect(watched.status).toMatchObject({
      branch: null,
      repo: null,
      pullRequest: null,
      problem: { kind: "not-a-repository", fix: null },
    });
    await h.advance(0);
    expect(all(peer.of(id), "pullRequest.updated")).toHaveLength(1);

    // Asking again, or refreshing, changes nothing a client shows.
    await peer.request("pullRequest.watch", { sessionId: id, watching: true });
    const refreshed = await peer.request("pullRequest.status", { sessionId: id, refresh: true });
    expect(refreshed.status.problem?.kind).toBe("not-a-repository");
    await h.advance(0);
    expect(all(peer.of(id), "pullRequest.updated")).toHaveLength(1);
    expect(checkConformance(peer.of(id))).toEqual([]);
  });

  it("has no log to send", async () => {
    h = harness();
    const peer = await h.connect();
    const { session } = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
    const error = await peer.failure("pullRequest.failedLog", {
      sessionId: session.id,
      checkId: "job:1",
    });
    expect(error.code).toBe(ErrorCodes.InvalidParams);
  });
});
