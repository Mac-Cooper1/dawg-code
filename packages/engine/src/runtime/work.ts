/**
 * Round 9 (review): what a session's work added up to since it was opened in this process, for
 * the status line's `cost.total_api_duration_ms`, `total_lines_added` and `total_lines_removed`.
 *
 * These are session totals, as `/cost` shows them: a subagent's requests and edits count in the
 * session that started it (and in that one's parent, for an agent an agent started), because a
 * subagent's `SessionWork` passes all it is told on to its parent's.
 *
 * - **API time** is measured here, in the client, for every request the session makes (turns,
 *   compaction, titles, auto mode's checks and other side requests): from sending the request
 *   until its last byte, its error or its abort. It does not count a wait for a free slot before
 *   sending (that is dawg's own queue, not the server). The server's own `timings` (llama.cpp)
 *   stay for tokens per second only: a server without them (Ollama, LM Studio) still counts, and
 *   llama-server's queueing, loading and transfer count too, as "time spent waiting for API
 *   responses" says.
 * - **Lines** are each edit's diff (`tool.finished` with a diff display: Write, Edit,
 *   NotebookEdit). An edit later undone by a rewind stays counted.
 *
 * Phase 6, milestone 10: and how long a background session's requests waited for the person's, so
 * a time limit on something that asks the model leaves that out (../model/deadline.ts).
 *
 * Nothing here is stored: a reopened session starts again from zero, as `total_duration_ms` does.
 */
import type { ModelClient, ModelRequest, ModelStreamEvent } from "../contracts/model.ts";
import type { LoggedEvent } from "./event-log.ts";

/** A positive finite number, else 0. */
function positive(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export class SessionWork {
  readonly #parent: SessionWork | null;
  #apiMs = 0;
  #added = 0;
  #removed = 0;
  /** Waits for the model going on now, when the first of them began, and the time of those over. */
  #waits = 0;
  #waitingSince = 0;
  #waitedMs = 0;
  readonly #now: () => number;

  /**
   * `parent`: the work of the session that started this one (a subagent's), or null. `now`: the
   * clock waits are measured on.
   */
  constructor(
    parent: SessionWork | null = null,
    now: () => number = parent === null ? () => performance.now() : parent.#now,
  ) {
    this.#parent = parent;
    this.#now = now;
  }

  /**
   * Phase 6, milestone 10: a background request waits for the model, until the returned function
   * is called. Waits at the same time count once; an agent's count in its parent's too.
   */
  waiting(): () => void {
    const parent = this.#parent?.waiting();
    if (this.#waits === 0) this.#waitingSince = this.#now();
    this.#waits += 1;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      this.#waits -= 1;
      if (this.#waits === 0) this.#waitedMs += this.#now() - this.#waitingSince;
      parent?.();
    };
  }

  /** Milliseconds background requests have waited for the model, up to now. */
  get waitedMs(): number {
    return this.#waitedMs + (this.#waits === 0 ? 0 : this.#now() - this.#waitingSince);
  }

  /** Milliseconds one request took, from sending to its end. */
  addApiTime(ms: number): void {
    const time = positive(ms);
    if (time === 0) return;
    this.#apiMs += time;
    this.#parent?.addApiTime(time);
  }

  /** Lines an edit added and removed. */
  addLines(added: number, removed: number): void {
    const plus = Math.floor(positive(added));
    const minus = Math.floor(positive(removed));
    if (plus === 0 && minus === 0) return;
    this.#added += plus;
    this.#removed += minus;
    this.#parent?.addLines(plus, minus);
  }

  /** Adds an edit's lines from its `tool.finished` event; any other event is ignored. */
  countEdit(event: LoggedEvent): void {
    if (event.event !== "tool.finished") return;
    const display = (event.payload as { display?: unknown }).display;
    if (typeof display !== "object" || display === null) return;
    const diff = display as { kind?: unknown; additions?: unknown; deletions?: unknown };
    if (diff.kind !== "diff") return;
    this.addLines(positive(diff.additions), positive(diff.deletions));
  }

  get apiDurationMs(): number {
    return Math.round(this.#apiMs);
  }

  get linesAdded(): number {
    return this.#added;
  }

  get linesRemoved(): number {
    return this.#removed;
  }
}

/**
 * A client whose every request's time, from sending until its last byte, error or abort, is
 * added to `work`. Wrap the client that sends (below any slot scheduler), so a wait for a slot
 * is not counted.
 */
export function timedClient(
  client: ModelClient,
  work: SessionWork,
  now: () => number = () => performance.now(),
): ModelClient {
  return {
    get endpoint() {
      return client.endpoint;
    },
    stream: (request: ModelRequest) => timedStream(client, request, work, now),
    countTokens: (request) => client.countTokens(request),
  };
}

async function* timedStream(
  client: ModelClient,
  request: ModelRequest,
  work: SessionWork,
  now: () => number,
): AsyncGenerator<ModelStreamEvent> {
  const started = now();
  try {
    yield* client.stream(request);
  } finally {
    // Reached at the reply's end, on an error, and when the reader stops early (an abort).
    work.addApiTime(now() - started);
  }
}
