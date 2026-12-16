/**
 * Runs in the mock engine (Phase 6, milestone 12): `dawg.send`, `dawg.runs` and `dawg.stop`, and
 * `dawg.run.updated` to the roster's watchers, from memory. The mock has no runner: a message waits
 * in its dawg's inbox until the person stops it, as one does in the engine while no dawg-code that
 * runs the dawgs' work is open. The Activity view (milestone 13) grows it.
 *
 * No Node APIs (the mock runs in a browser tab too).
 */
import {
  askedText,
  DAWG_RUN_LIMITS,
  type DawgRunInfo,
  ErrorCodes,
  type MethodResult,
  type ParsedParams,
  RpcError,
} from "@dawg/protocol";

export interface MockRunsHost {
  now(): number;
  /** Throws as `dawg.get` does for a dawg that is not there. */
  check(dawgId: string): void;
  /** Tells the roster's watchers. */
  tell(dawgId: string, run: DawgRunInfo): void;
}

export class MockDawgRuns {
  readonly #host: MockRunsHost;
  /** By dawg, oldest first. */
  readonly #runs = new Map<string, DawgRunInfo[]>();
  #made = 0;

  constructor(host: MockRunsHost) {
    this.#host = host;
  }

  send({ dawgId, message }: ParsedParams<"dawg.send">): MethodResult<"dawg.send"> {
    this.#host.check(dawgId);
    const text = message.trim();
    if (text === "") {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        "Say what the dawg should do: the message is empty.",
      );
    }
    const runs = this.#runs.get(dawgId) ?? [];
    if (runs.filter((run) => run.status === "queued").length >= DAWG_RUN_LIMITS.inboxMessages) {
      throw new RpcError(ErrorCodes.InvalidState, "This dawg has 100 messages waiting already.");
    }
    this.#made += 1;
    const run: DawgRunInfo = {
      runId: `r-${String(this.#made).padStart(12, "0")}`,
      dawgId,
      sessionId: null,
      run: { cause: "send", from: null },
      asked: askedText(text),
      status: "queued",
      sentAt: this.#host.now(),
      startedAt: null,
      endedAt: null,
      report: null,
    };
    this.#runs.set(dawgId, [...runs, run]);
    this.#host.tell(dawgId, run);
    return { run };
  }

  runs({ dawgId, limit }: ParsedParams<"dawg.runs">): MethodResult<"dawg.runs"> {
    this.#host.check(dawgId);
    const all = [...(this.#runs.get(dawgId) ?? [])].reverse();
    const order = (run: DawgRunInfo) =>
      run.status === "queued" ? 0 : run.status === "ended" ? 2 : 1;
    const sorted = all.sort((a, b) => order(a) - order(b));
    return { runs: sorted.slice(0, limit ?? DAWG_RUN_LIMITS.listed) };
  }

  stop({ dawgId, runId }: ParsedParams<"dawg.stop">): MethodResult<"dawg.stop"> {
    this.#host.check(dawgId);
    const runs = this.#runs.get(dawgId) ?? [];
    const index = runs.findIndex((run) => run.runId === runId);
    const run = runs[index];
    if (run === undefined || run.status === "ended") return { stopped: false };
    const now = this.#host.now();
    const stopped: DawgRunInfo = {
      ...run,
      status: "ended",
      endedAt: now,
      report: {
        outcome: "stopped",
        limit: null,
        why: "The person stopped it before it started.",
        answer: null,
        workMs: 0,
        tokens: 0,
        files: null,
        homeBytes: null,
        remembered: [],
        unanswered: [],
        notRun: [],
      },
    };
    this.#runs.set(
      dawgId,
      runs.map((r, i) => (i === index ? stopped : r)),
    );
    this.#host.tell(dawgId, stopped);
    return { stopped: true };
  }

  /** A dawg deleted: its runs go with it. */
  forget(dawgId: string): void {
    this.#runs.delete(dawgId);
  }
}
