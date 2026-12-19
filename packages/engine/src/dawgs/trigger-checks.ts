/**
 * Watching a pull request's checks (Phase 6, milestone 18): looked at every `LOOK_MS` while the
 * trigger is on, through the same readers the app's header uses, pointed at the one repository and
 * number the card showed (../pull-request/named.ts). gh and glab run as the person, in a folder of
 * dawg-code's own, never in the dawg's.
 *
 * - **What counts:** a check that finishes, or whose result is another than last time. Not one that
 *   begins, nor one still the same. The first look only takes note of how they stand.
 * - **As seen last** is kept with the trigger (`seen`), so after a restart, or after a pause of the
 *   dawg, it is compared with that. Of more than `MAX_SEEN_CHECKS` the first by id are kept, which
 *   are the same ones at every look; the rest are not compared, and Jobs says so.
 * - **When they cannot be read** (gh is not signed in or not installed, no network) it says why, and
 *   looks again at its next time. Nobody is asked to sign in.
 * - **Merged or closed**, its checks are looked at less often: they seldom change any more.
 */
import type { PullRequest, PullRequestCheck } from "@dawg/protocol";
import { lookUpNamed, type NamedDeps, type NamedPullRequest } from "../pull-request/named.ts";
import type { Happened, SeenChecks } from "../schedule/durable-trigger.ts";
import { MAX_SEEN_CHECKS } from "../schedule/durable-trigger.ts";
import type { Gate } from "./trigger-gate.ts";
import { Gathering } from "./trigger-happened.ts";
import { TRIGGERS } from "./words.ts";

/** How often a pull request's checks are looked at. */
export const LOOK_MS = 3 * 60_000;
/** And once it is merged or closed. */
export const ENDED_LOOK_MS = 30 * 60_000;

export interface ChecksWatchOptions {
  wanted: NamedPullRequest;
  /** How its checks stood when they were last seen; null before any look. */
  seen: SeenChecks | null;
  /** What the lookup runs with, made at each look. */
  deps(): NamedDeps;
  /** Shared by every pull request looked at: how many are at once. */
  gate?: Gate;
}

/**
 * The checks as they are kept, and what finished or changed since `before`. Only what was kept is
 * compared: a check that may have been left out then is not known to be new.
 */
export function changedChecks(
  before: SeenChecks | null,
  checks: readonly PullRequestCheck[],
): { seen: SeenChecks; lines: string[] } {
  const seen: SeenChecks = {
    checks: [...checks]
      // By id, as the answer's order may be another each time.
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, MAX_SEEN_CHECKS)
      .map(({ id, name, status }) => ({ id, name: name.slice(0, 200), status })),
  };
  if (before === null) return { seen, lines: [] };
  const was = new Map(before.checks.map((check) => [check.id, check.status]));
  // Full, it held every check up to its last, and says nothing of those after.
  const last = before.checks.length < MAX_SEEN_CHECKS ? null : before.checks.at(-1);
  const lines: string[] = [];
  for (const check of checks) {
    const status = was.get(check.id);
    if (check.status === "pending" || check.status === status) continue;
    if (status === undefined && last != null && check.id > last.id) continue;
    lines.push(TRIGGERS.checkLine(check.name, check.workflow, check.status, status ?? null));
  }
  return { seen, lines };
}

export class ChecksWatch {
  readonly #o: ChecksWatchOptions;
  readonly #gathered = new Gathering();
  readonly #stop = new AbortController();
  #seen: SeenChecks | null;
  /** How they stand changed since it was last kept. */
  #unkept = false;
  #problem: string | null = null;
  #reads = true;
  #nextAt = 0;
  #looking: Promise<void> | null = null;
  #closed = false;

  constructor(options: ChecksWatchOptions) {
    this.#o = options;
    this.#seen = options.seen;
  }

  problem(): string | null {
    return this.#problem;
  }

  /** Its checks are read: the last look found them, or none has ended yet. */
  get reading(): boolean {
    return this.#reads;
  }

  look(now: number): void {
    if (this.#closed || this.#looking !== null || now < this.#nextAt) return;
    this.#nextAt = now + LOOK_MS;
    const { gate } = this.#o;
    const ask = async () =>
      // Stopped while it waited its turn: gh is not started for it.
      this.#closed
        ? null
        : lookUpNamed(this.#o.wanted, { ...this.#o.deps(), signal: this.#stop.signal });
    this.#looking = (gate === undefined ? ask() : gate.run(ask))
      .then((answer) => {
        if (this.#closed || answer === null) return;
        if (answer.kind === "problem") {
          this.#failed(answer.why);
          return;
        }
        this.#found(answer.pullRequest, now);
      })
      .catch((error: unknown) => {
        this.#failed(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.#looking = null;
      });
  }

  #failed(why: string): void {
    this.#reads = false;
    this.#problem = TRIGGERS.checksNotRead(why);
  }

  #found(pullRequest: PullRequest, now: number): void {
    this.#reads = true;
    const all = pullRequest.checks.length;
    this.#problem = all > MAX_SEEN_CHECKS ? TRIGGERS.manyChecks(all, MAX_SEEN_CHECKS) : null;
    const { seen, lines } = changedChecks(this.#seen, pullRequest.checks);
    if (JSON.stringify(seen) !== JSON.stringify(this.#seen)) {
      this.#seen = seen;
      this.#unkept = true;
    }
    for (const line of lines) this.#gathered.add(line, now);
    if (pullRequest.state === "merged" || pullRequest.state === "closed") {
      this.#nextAt = now + ENDED_LOOK_MS;
      this.#problem = TRIGGERS.pullRequestEnded(pullRequest.state);
    }
  }

  /** How the checks stand, when that is not kept yet: to be kept with what happened. */
  unkept(): SeenChecks | null {
    return this.#unkept ? this.#seen : null;
  }

  kept(seen: SeenChecks): void {
    if (this.#seen === seen) this.#unkept = false;
  }

  /** What one look found is one lot: nothing more is waited for. */
  settled(): boolean {
    return !this.#gathered.empty;
  }

  take(): Happened | null {
    return this.#gathered.take();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#stop.abort();
    await this.#looking?.catch(() => {});
  }
}
