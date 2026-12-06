/**
 * A session's pull request in the mock engine (round 6: `pullRequest.status`, `pullRequest.watch`,
 * `pullRequest.failedLog`), answered as the real engine answers a folder outside a git
 * repository: no branch, no repository, no pull request, so the header shows nothing and other
 * specs' screens and tab order stay as they were. The mock never runs gh or git; the header's
 * states are covered by unit tests and by an e2e spec on the real engine with a fake gh.
 */
import { ErrorCodes, type PullRequestStatus, RpcError } from "@dawg/protocol";
import type { MockSession } from "./session.ts";

/** Before the first lookup, as the real engine's tracker starts. */
const NOT_LOOKED_UP: PullRequestStatus = {
  branch: null,
  repo: null,
  pullRequest: null,
  problem: null,
  checkedAt: null,
  checking: false,
};

export class MockPullRequests {
  readonly #now: () => number;
  /** The status per session once something asked for it. */
  readonly #statuses = new Map<string, PullRequestStatus>();

  constructor(now: () => number) {
    this.#now = now;
  }

  /** What is known; with `refresh`, looked up again (and published, as the real engine does). */
  status(session: MockSession, refresh: boolean): PullRequestStatus {
    const known = this.#statuses.get(session.id);
    if (known !== undefined && !refresh) return known;
    return this.#lookUp(session);
  }

  /** The first watch looks up and publishes; later ones answer what is known. */
  watch(session: MockSession, watching: boolean): PullRequestStatus {
    const known = this.#statuses.get(session.id);
    if (known !== undefined) return known;
    return watching ? this.#lookUp(session) : NOT_LOOKED_UP;
  }

  /** No check is failing outside a repository, so no log is there to send. */
  failedLog(session: MockSession, checkId: string): never {
    const status = this.#statuses.get(session.id);
    const check = status?.pullRequest?.checks.find((c) => c.id === checkId);
    throw new RpcError(
      ErrorCodes.InvalidParams,
      check === undefined
        ? `The pull request has no check ${checkId}.`
        : `The check ${check.name} has no log to send.`,
    );
  }

  forget(sessionId: string): void {
    this.#statuses.delete(sessionId);
  }

  #lookUp(session: MockSession): PullRequestStatus {
    const status: PullRequestStatus = {
      branch: null,
      repo: null,
      pullRequest: null,
      problem: {
        kind: "not-a-repository",
        message: "This session's folder is not in a git repository.",
        fix: null,
      },
      checkedAt: this.#now(),
      checking: false,
    };
    const before = this.#statuses.get(session.id);
    this.#statuses.set(session.id, status);
    // As the real engine: published only when what a client shows changes.
    if (before === undefined) session.emit("pullRequest.updated", { status });
    return status;
  }
}
