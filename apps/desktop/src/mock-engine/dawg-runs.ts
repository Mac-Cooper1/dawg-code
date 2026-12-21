/**
 * Runs in the mock engine (Phase 6, milestones 12 and 13): `dawg.send`, `dawg.runs`, `dawg.stop`
 * and `dawg.markRead`, and `dawg.run.updated` to the roster's watchers, from memory. Milestone 13
 * gives it a runner, for the Activity view and its tests:
 *
 * - a message starts a run of its dawg when no other run of it is at work, the dawg is not paused
 *   and "Pause all" is off; one at a time per dawg, in the order sent;
 * - a run is a session of its own, open on no connection: `session.replay` reads it, and its asks
 *   are answered by its id from any connection (`respond`), as the engine's are;
 * - it reads a note, and when its message names a site ("site", "page" or "web") it asks to open
 *   one and waits for the person; otherwise it writes its answer. Each ends with a report, unread
 *   until `dawg.markRead`;
 * - turning "Pause all" on stops a run at work where it is (`pauseAllChanged`); one that waits
 *   keeps its ask open.
 *
 * The team "alone" starts with runs of each kind (`seed`). No Node APIs (the mock runs in a
 * browser tab too).
 */
import {
  askedText,
  DAWG_RUN_LIMITS,
  type Dawg,
  type DawgRun,
  type DawgRunInfo,
  type DawgRunOutcome,
  type DawgRunReport,
  ErrorCodes,
  type MethodResult,
  type ParsedParams,
  type PermissionResponse,
  RpcError,
} from "@dawg/protocol";
import { MOCK_DEFAULT_MODEL_ID } from "../shared/mock-models.ts";
import type { MockClock } from "./api.ts";
import { earlierToday } from "./earlier-today.ts";
import { IDLE, WORKING } from "./generate.ts";
import { type Step, scaledDelay } from "./player.ts";
import { MockSession } from "./session.ts";

export interface MockRunsHost {
  now(): number;
  /** Throws as `dawg.get` does for a dawg that is not there. */
  check(dawgId: string): void;
  /** Tells the roster's watchers. */
  tell(dawgId: string, run: DawgRunInfo): void;
  // Milestone 13: the runner's needs. ---------------------------------------------------------
  clock: MockClock;
  speed(): number;
  homeDir: string;
  /** Whether a run of this dawg may start: it is there and unpaused, and "Pause all" is off. */
  mayStart(dawgId: string): boolean;
  /** Whether the dawg itself is paused, which its line on the roster says before any report. */
  paused(dawgId: string): boolean;
  /** What the dawg shows on the roster while a run works or waits, or its reports wait; null: none. */
  show(dawgId: string, shown: [Dawg["state"], string] | null): void;
  /** Plays steps on a run's session, as the engine plays its sessions'. */
  play(session: MockSession, steps: Step[]): void;
  /** Milestone 13 (review): a run wrote a line to its dawg's memory, which can be undone. */
  remember(dawgId: string, sessionId: string, line: string): void;
}

/** What the roster says of a dawg whose report waits to be read, as the engine says it. */
export const MOCK_REPORT_LINES = {
  toRead: "A report to read",
  atALimit: "Stopped at a limit",
  couldNotFinish: "A run could not finish",
} as const;

/** The engine's words for a run the person, or "Pause all", stopped. */
const STOPPED = {
  beforeStart: "The person stopped it before it started.",
  byPerson: "The person stopped it.",
  pausedAll: "You paused all dawgs, so it stopped where it was.",
};

/** The site a run asks to open, and what it answers with it or without it. */
const SITE = "sheets-help.example";
const ANSWERS = {
  withSite:
    "All three apps guess the order from the first dates that cannot be a month, like 25/03. Two of them ask when every date in the file could be either. Asking looks right here.",
  withoutSite:
    "Without that page: the apps I could read guess the order from the first dates that cannot be a month, like 25/03. Asking looks right here.",
  plain: "Done. The notes are in its folder, in notes.md.",
};

interface MockRun {
  info: DawgRunInfo;
  /** The run's own session, once it started. */
  session: MockSession | null;
  turnId: string | null;
  /** Its ask, while it waits on the person. */
  asking: { requestId: string; toolCallId: string } | null;
  /** Seeded at work: it reads on until it is stopped. */
  endless: boolean;
}

function emptyReport(outcome: DawgRunOutcome, why: string | null): DawgRunReport {
  return {
    outcome,
    limit: null,
    why,
    answer: null,
    workMs: 0,
    tokens: 0,
    files: null,
    homeBytes: null,
    remembered: [],
    unanswered: [],
    notRun: [],
  };
}

export class MockDawgRuns {
  readonly #host: MockRunsHost;
  /** By dawg, oldest first. */
  readonly #runs = new Map<string, MockRun[]>();
  /** Runs' sessions by their id, for `session.replay` and the answers to their asks. */
  readonly #sessions = new Map<string, MockRun>();
  /** Dawgs whose messages wait, with the line that says why (the seeded day's limit). */
  readonly #held = new Map<string, string>();
  #made = 0;

  constructor(host: MockRunsHost) {
    this.#host = host;
  }

  // The protocol ---------------------------------------------------------------------------------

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
    if (
      runs.filter((run) => run.info.status === "queued").length >= DAWG_RUN_LIMITS.inboxMessages
    ) {
      throw new RpcError(ErrorCodes.InvalidState, "This dawg has 100 messages waiting already.");
    }
    const run = this.#queue(dawgId, text, this.#host.now());
    this.#tell(run);
    this.#soon(dawgId);
    return { run: { ...run.info } };
  }

  runs({ dawgId, limit }: ParsedParams<"dawg.runs">): MethodResult<"dawg.runs"> {
    this.#host.check(dawgId);
    const all = [...(this.#runs.get(dawgId) ?? [])].reverse().map((run) => ({ ...run.info }));
    const order = (run: DawgRunInfo) =>
      run.status === "queued" ? 0 : run.status === "ended" ? 2 : 1;
    const sorted = all.sort((a, b) => order(a) - order(b));
    return { runs: sorted.slice(0, limit ?? DAWG_RUN_LIMITS.listed) };
  }

  stop({ dawgId, runId }: ParsedParams<"dawg.stop">): MethodResult<"dawg.stop"> {
    this.#host.check(dawgId);
    const run = this.#runs.get(dawgId)?.find((one) => one.info.runId === runId);
    if (run === undefined || run.info.status === "ended") return { stopped: false };
    const before = run.info.status === "queued";
    // The person's own act: its report is read from the start.
    this.#end(
      run,
      {
        ...emptyReport("stopped", before ? STOPPED.beforeStart : STOPPED.byPerson),
        workMs: this.#workMs(run),
      },
      true,
    );
    return { stopped: true };
  }

  markRead({ dawgId, runIds }: ParsedParams<"dawg.markRead">): MethodResult<"dawg.markRead"> {
    this.#host.check(dawgId);
    for (const run of this.#runs.get(dawgId) ?? []) {
      if (runIds.includes(run.info.runId) && run.info.status === "ended") this.#markRead(run);
    }
    return {};
  }

  /** A run's session, for `session.replay`. */
  session(sessionId: string): MockSession | undefined {
    return this.#sessions.get(sessionId)?.session ?? undefined;
  }

  /**
   * The answer to a run's ask, from any connection. False when the session is no run's; throws as
   * the engine does when the ask is not waiting.
   */
  respond(sessionId: string, requestId: string, response: PermissionResponse): boolean {
    const run = this.#sessions.get(sessionId);
    if (run === undefined) return false;
    const { session, asking, turnId } = run;
    if (session === null || asking?.requestId !== requestId || turnId === null) {
      throw new RpcError(
        ErrorCodes.RequestNotFound,
        `No permission request ${requestId} is waiting for an answer`,
      );
    }
    run.asking = null;
    session.emit("request.resolved", {
      kind: "permission",
      turnId,
      requestId,
      outcome: "answered",
      response,
    });
    session.emit("session.status", { ...WORKING, message: "Working" });
    this.#update(run, { status: "working" });
    this.#host.show(run.info.dawgId, ["working", `Reading ${SITE}`]);
    this.#host.play(session, this.#afterAnswer(run, asking.toolCallId, response));
    return true;
  }

  /** Milestone 13: "Pause all" turned on stops each run at work; turned off, messages may start. */
  pauseAllChanged(on: boolean): void {
    for (const runs of this.#runs.values()) {
      for (const run of runs) {
        if (!on || run.info.status !== "working") continue;
        const report = { ...emptyReport("stopped", STOPPED.pausedAll), workMs: this.#workMs(run) };
        this.#end(run, report, true);
      }
    }
    if (!on) for (const dawgId of this.#runs.keys()) this.#soon(dawgId);
  }

  /** Milestone 16: the battery's hold changed: once it lifts, messages may start. */
  holdChanged(): void {
    for (const dawgId of this.#runs.keys()) this.#soon(dawgId);
  }

  /** A dawg was paused or resumed: its line follows, and once resumed its messages may start. */
  pausedChanged(dawgId: string): void {
    this.#showFor(dawgId);
    this.#soon(dawgId);
  }

  // Milestone 15: jobs' runs (dawg-jobs.ts). -----------------------------------------------------

  /** A run of a job, left in the dawg's inbox as its schedule (or "Run now") would leave it. */
  queueJob(
    dawgId: string,
    prompt: string,
    job: NonNullable<DawgRun["job"]>,
    /** Milestone 18: "trigger" for a job that starts on an event. */
    cause: "job" | "trigger" = "job",
  ): DawgRunInfo {
    const run = this.#queue(dawgId, prompt, this.#host.now(), null, job);
    run.info.run = { ...run.info.run, cause };
    this.#tell(run);
    this.#soon(dawgId);
    return { ...run.info };
  }

  /** A job's run that ended before the mock started, its report read: the team's past. */
  endedJob(
    dawgId: string,
    prompt: string,
    job: NonNullable<DawgRun["job"]>,
    at: number,
    report: Partial<DawgRunReport> & Pick<DawgRunReport, "outcome">,
    cause: "job" | "trigger" = "job",
  ): DawgRunInfo {
    const run = this.#queue(dawgId, prompt, at, null, job);
    run.info = {
      ...run.info,
      run: { ...run.info.run, cause },
      status: "ended",
      startedAt: at,
      endedAt: at + (report.workMs ?? 60_000),
      report: { ...emptyReport(report.outcome, null), workMs: 60_000, ...report },
      read: true,
    };
    return { ...run.info };
  }

  /** A run of a dawg's as it is now, or null when there is none. */
  info(dawgId: string, runId: string): DawgRunInfo | null {
    const run = this.#runs.get(dawgId)?.find((one) => one.info.runId === runId);
    return run === undefined ? null : { ...run.info };
  }

  /** A dawg deleted: its runs go with it. */
  forget(dawgId: string): void {
    for (const run of this.#runs.get(dawgId) ?? []) {
      run.session?.player?.stop();
      if (run.session !== null) this.#sessions.delete(run.session.id);
    }
    this.#runs.delete(dawgId);
    this.#held.delete(dawgId);
  }

  // The team "alone" -----------------------------------------------------------------------------

  /**
   * Milestone 13: the mockup's afternoon. Rex at work on a run, Scout's run waiting to open a new
   * site, Moose stopped at its limit and Biscuit at its day's, each with reports before.
   */
  seed(ids: Readonly<Record<"rex" | "scout" | "biscuit" | "moose", string>>): void {
    const now = this.#host.now();
    const minutes = (count: number) => count * 60_000;
    const ended = (
      dawgId: string,
      asked: string,
      at: number,
      report: Partial<DawgRunReport> & Pick<DawgRunReport, "outcome">,
      read: boolean,
      from: DawgRunInfo["run"]["from"] = null,
    ) => {
      const run = this.#queue(dawgId, asked, at, from);
      run.info = {
        ...run.info,
        status: "ended",
        startedAt: at,
        endedAt: Math.min(now, at + (report.workMs ?? minutes(2))),
        report: { ...emptyReport(report.outcome, null), workMs: minutes(2), ...report },
        read,
      };
      return run;
    };
    const day = 24 * 60 * 60_000;
    ended(
      ids.rex,
      "Draft the plan for 0.9 from the issues tagged 0.9.",
      now - 12 * day,
      { outcome: "failed", why: "It ended with an error and no answer.", workMs: minutes(1) },
      true,
    );
    ended(
      ids.rex,
      "Check the dates in the 0.9 plan against the calendar.",
      now - 5 * day,
      {
        outcome: "finished",
        answer:
          "The dates hold. Friday 18 December is also the day the calendar has you away after noon, so the release should go out in the morning.",
        tokens: 31_000,
      },
      true,
    );
    const morning = ended(
      ids.rex,
      "Write three lines on what moved in Tally since yesterday.",
      earlierToday(now, minutes(480)),
      {
        outcome: "needs-you",
        answer:
          "Moved: the notes for 0.9 are written and checked. Stuck: nothing. Needs you: decide whether a PDF over forty lines is in the notes.",
        tokens: 58_000,
        files: { changed: ["checks/morning-14-dec.md"], more: 0 },
        remembered: ["The notes for 0.9 are checked."],
        unanswered: [
          "Run a command: uv run pytest -q",
          "Let Rex hand work to Moose? Nobody answered in time, so it went on without.",
        ],
        offers: [{ line: 1, dawgId: ids.rex, grant: { kind: "dawg", dawgId: ids.moose } }],
      },
      false,
    );
    // Review: its transcript can be read, and what it remembered undone.
    this.#seedTranscript(morning, ["checks/morning-14-dec.md"]);
    this.#host.remember(ids.rex, morning.session?.id ?? "", "The notes for 0.9 are checked.");
    ended(
      ids.scout,
      "Collect what people asked for in the last month of feedback emails.",
      now - 6 * day,
      {
        outcome: "finished",
        answer:
          "Forty emails asked for something. Most asked for tips split by what each person ordered; that is in 0.9.",
        files: { changed: ["feedback-november.md"], more: 0 },
        tokens: 140_000,
      },
      true,
    );
    ended(
      ids.moose,
      "Make the CSV import read day-first dates, with a test from a file made by 0.8.",
      now - 4 * day,
      {
        outcome: "finished",
        answer: "The import reads day-first dates now, and says when a file could be either.",
        tokens: 640_000,
        files: {
          changed: ["tally/src/tally/import/csv.py", "tally/tests/test_csv_dates.py"],
          more: 0,
        },
      },
      true,
    );
    ended(
      ids.moose,
      "Update the CSV test files for 0.9's date order.",
      earlierToday(now, minutes(100)),
      {
        outcome: "limit",
        limit: "minutesPerRun",
        why: "It stopped at its limit of 30 minutes of work in a run.",
        workMs: minutes(30),
        tokens: 1_200_000,
        answer:
          "I had changed nine of the fourteen test files to day-first dates when the time ran out. The other five still read month first.",
        files: {
          changed: [
            "tally/tests/data/receipts-day-first.csv",
            "tally/tests/data/split-even.csv",
            "tally/tests/data/refunds.csv",
          ],
          more: 6,
        },
        notRun: [
          "Hooks in tally/.dawg/settings.json were not run: they wait for your approval, in a chat with this dawg.",
        ],
      },
      false,
    );
    ended(
      ids.biscuit,
      "Rewrite the front page of the docs site in plain words.",
      earlierToday(now, minutes(160)),
      {
        outcome: "finished",
        answer:
          "The front page is half as long and starts with what Tally does, in one sentence. The install steps moved to their own page.",
        files: { changed: ["docs/index.md", "docs/install.md"], more: 0 },
        tokens: 120_000,
      },
      true,
    );
    // Biscuit is at its day's limit: its messages wait.
    this.#held.set(
      ids.biscuit,
      "At today's limit of 60 minutes of work: its messages wait until tomorrow",
    );
    this.#queue(
      ids.biscuit,
      "Write the line for the notes about dates in old CSV files.",
      earlierToday(now, minutes(30)),
    );
    // Rex works on, and Scout's run waits on the person.
    const rex = this.#queue(
      ids.rex,
      "Put the bugs in BUGS.md in order: what blocks 0.9 first.",
      earlierToday(now, minutes(9)),
    );
    rex.endless = true;
    this.#queue(
      ids.scout,
      "Find out how other apps read a date like 03/04 in a CSV file, and whether they let people choose. Read the web page that explains it best.",
      earlierToday(now, minutes(2)),
    );
    for (const id of Object.values(ids)) {
      this.#showFor(id);
      this.#soon(id);
    }
  }

  /** A seeded run's session: its message, a file read, and its answer, ended. */
  #seedTranscript(run: MockRun, files: readonly string[]): void {
    const at = run.info.startedAt ?? run.info.sentAt;
    const session = this.#newSession(run, at);
    const turnId = run.turnId as string;
    session.emit("session.status", { ...WORKING, message: "Working" });
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text: run.info.asked }], mentions: [] },
      command: null,
      dawgRun: run.info.run,
    });
    for (const file of files) {
      const messageId = session.ids.fresh("message");
      const toolCallId = session.ids.fresh("call");
      session.emit("message.started", { turnId, messageId });
      session.emit("message.finished", {
        turnId,
        messageId,
        text: "",
        reasoning: null,
        toolCalls: [{ toolCallId, toolName: "Write" }],
      });
      session.emit("tool.started", {
        turnId,
        messageId,
        toolCallId,
        toolName: "Write",
        input: { file_path: `${session.settings.cwd}/${file}`, content: "…" },
      });
      session.emit("tool.finished", {
        turnId,
        toolCallId,
        toolName: "Write",
        outcome: "success",
        content: [{ type: "text", text: `The file ${file} has been written.` }],
        display: null,
        durationMs: 12,
      });
    }
    const answer = run.info.report?.answer ?? "";
    const messageId = session.ids.fresh("message");
    session.emit("message.started", { turnId, messageId });
    session.emit("message.delta", { turnId, messageId, text: answer });
    session.emit("message.finished", {
      turnId,
      messageId,
      text: answer,
      reasoning: null,
      toolCalls: [],
    });
    session.emit("turn.finished", {
      turnId,
      stopReason: "completed",
      finalText: answer,
      error: null,
      durationMs: run.info.report?.workMs ?? 0,
    });
    session.emit("session.status", IDLE);
    run.info = { ...run.info, sessionId: session.id };
  }

  /** A run's own session, open on no connection, read by `session.replay`. */
  #newSession(run: MockRun, at: number): MockSession {
    const home = `${this.#host.homeDir}/.dawg/dawgs/${run.info.dawgId}/home`;
    const session = new MockSession(
      {
        id: `run-${run.info.runId.slice(2)}`,
        settings: {
          title: null,
          cwd: home,
          projectDir: home,
          mode: "default",
          model: MOCK_DEFAULT_MODEL_ID,
          effort: null,
          archived: false,
          additionalDirectories: [],
        },
        createdAt: at,
      },
      { clock: this.#host.clock, onTurnEnded: () => {} },
    );
    run.session = session;
    run.turnId = session.ids.fresh("turn");
    this.#sessions.set(session.id, run);
    return session;
  }

  // Running ----------------------------------------------------------------------------------------

  #queue(
    dawgId: string,
    text: string,
    sentAt: number,
    from: DawgRunInfo["run"]["from"] = null,
    job?: NonNullable<DawgRun["job"]>,
  ): MockRun {
    this.#made += 1;
    const run: MockRun = {
      info: {
        runId: `r-${String(this.#made).padStart(12, "0")}`,
        dawgId,
        sessionId: null,
        // Milestone 15: a job's run names its job.
        run:
          job !== undefined
            ? { cause: "job", from: null, job }
            : { cause: from === null ? "send" : "handoff", from },
        asked: askedText(text),
        status: "queued",
        sentAt,
        startedAt: null,
        endedAt: null,
        report: null,
        read: false,
      },
      session: null,
      turnId: null,
      asking: null,
      endless: false,
    };
    this.#runs.set(dawgId, [...(this.#runs.get(dawgId) ?? []), run]);
    return run;
  }

  /** Looks at the dawg's messages once the clock moves on, never inside the request. */
  #soon(dawgId: string): void {
    this.#host.clock.setTimeout(() => this.#next(dawgId), this.#delay(300));
  }

  #delay(ms: number): number {
    return scaledDelay(ms, this.#host.speed());
  }

  #next(dawgId: string): void {
    const runs = this.#runs.get(dawgId);
    if (runs === undefined || this.#held.has(dawgId)) return;
    if (runs.some(({ info }) => info.status === "working" || info.status === "waiting")) return;
    if (!this.#host.mayStart(dawgId)) return;
    const next = runs.find(({ info }) => info.status === "queued");
    if (next !== undefined) this.#start(next);
  }

  #start(run: MockRun): void {
    const now = this.#host.now();
    const session = this.#newSession(run, now);
    session.emit("session.status", { ...WORKING, message: "Working" });
    session.emit("turn.started", {
      turnId: run.turnId as string,
      prompt: { content: [{ type: "text", text: run.info.asked }], mentions: [] },
      command: null,
      dawgRun: run.info.run,
    });
    this.#update(run, { status: "working", sessionId: session.id, startedAt: now });
    this.#host.show(run.info.dawgId, ["working", "Reading notes.md"]);
    this.#host.play(session, this.#work(run));
  }

  /** It reads a note; then asks to open a site, reads on, or writes its answer. */
  #work(run: MockRun): Step[] {
    const session = run.session as MockSession;
    const turnId = run.turnId as string;
    const live = () => run.info.status === "working";
    const read = (file: string, delay: number): Step => ({
      delay,
      run: () => {
        if (!live()) return;
        const messageId = session.ids.fresh("message");
        const toolCallId = session.ids.fresh("call");
        session.emit("message.started", { turnId, messageId });
        session.emit("message.finished", {
          turnId,
          messageId,
          text: "",
          reasoning: null,
          toolCalls: [{ toolCallId, toolName: "Read" }],
        });
        session.emit("tool.started", {
          turnId,
          messageId,
          toolCallId,
          toolName: "Read",
          input: { file_path: `${session.settings.cwd}/${file}` },
        });
        session.emit("tool.finished", {
          turnId,
          toolCallId,
          toolName: "Read",
          outcome: "success",
          content: [{ type: "text", text: "     1\t# Notes\n" }],
          display: null,
          durationMs: 12,
        });
        this.#host.show(run.info.dawgId, ["working", `Reading ${file}`]);
      },
    });
    const steps: Step[] = [read("notes.md", this.#delay(700))];
    if (run.endless) {
      // At work until something stops it: a file at a time, slowly.
      // A second at least between reads, however fast the mock plays: it never ends by itself.
      const again = (count: number): Step => ({
        delay: Math.max(this.#delay(3000), 1000),
        run: () => {
          if (!live()) return;
          read(count % 2 === 0 ? "BUGS.md" : "plan-0.9.md", 0).run();
          this.#host.play(session, [again(count + 1)]);
        },
      });
      return [...steps, again(0)];
    }
    if (!/\b(site|page|web)\b/i.test(run.info.asked)) {
      return [...steps, this.#answer(run, ANSWERS.plain, this.#delay(800), [])];
    }
    return [
      ...steps,
      {
        delay: this.#delay(800),
        run: () => {
          if (!live()) return;
          const messageId = session.ids.fresh("message");
          const toolCallId = session.ids.fresh("call");
          const requestId = session.ids.fresh("request");
          const text =
            "Two apps document it, and both guess. The clearest page on why a guess goes wrong is on a site I have not opened before.";
          const input = { url: `https://${SITE}/import/dates`, prompt: "How are dates read?" };
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text });
          session.emit("message.finished", {
            turnId,
            messageId,
            text,
            reasoning: null,
            toolCalls: [{ toolCallId, toolName: "WebFetch" }],
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId,
            toolName: "WebFetch",
            input,
          });
          session.emit("permission.requested", {
            turnId,
            request: {
              requestId,
              toolCallId,
              toolName: "WebFetch",
              input,
              title: "Open a new site",
              reason: `It has not opened ${SITE} before. Nobody is watching this run, so it waits for you.`,
              suggestions: [`WebFetch(domain:${SITE})`],
            },
          });
          session.emit("session.status", {
            status: "waiting",
            waitingOn: "permission",
            message: "Waiting for permission",
            queuePosition: null,
          });
          run.asking = { requestId, toolCallId };
          this.#update(run, { status: "waiting" });
          this.#host.show(run.info.dawgId, ["needs-you", "open a new site"]);
        },
      },
    ];
  }

  /**
   * After the person's answer: the page read (or not), then its answer. It reads for a while, so
   * a window closed at once is closed before the run ends.
   */
  #afterAnswer(run: MockRun, toolCallId: string, response: PermissionResponse): Step[] {
    const session = run.session as MockSession;
    const turnId = run.turnId as string;
    const allowed = response.behavior === "allow";
    return [
      {
        // Played at a person's pace (not at once), it reads for two seconds at least.
        delay: Number.isFinite(this.#host.speed()) ? Math.max(this.#delay(2000), 2000) : 0,
        run: () => {
          if (run.info.status !== "working") return;
          session.emit("tool.finished", {
            turnId,
            toolCallId,
            toolName: "WebFetch",
            outcome: allowed ? "success" : "denied",
            content: [
              {
                type: "text",
                text: allowed ? "The page says why a wrong guess changes amounts." : "Denied.",
              },
            ],
            display: null,
            durationMs: 400,
          });
        },
      },
      this.#answer(
        run,
        allowed ? ANSWERS.withSite : ANSWERS.withoutSite,
        this.#delay(800),
        allowed ? [`${SITE} explains how spreadsheets read dates, and is reliable.`] : [],
      ),
    ];
  }

  /** Its last message, which is its report's answer, then the report. */
  #answer(run: MockRun, text: string, delay: number, remembered: string[]): Step {
    return {
      delay,
      run: () => {
        if (run.info.status !== "working") return;
        const session = run.session as MockSession;
        const turnId = run.turnId as string;
        const messageId = session.ids.fresh("message");
        session.emit("message.started", { turnId, messageId });
        session.emit("message.delta", { turnId, messageId, text });
        session.emit("message.finished", {
          turnId,
          messageId,
          text,
          reasoning: null,
          toolCalls: [],
        });
        // Review: what it remembered is in its dawg's memory, and can be undone from its report.
        for (const line of remembered) this.#host.remember(run.info.dawgId, session.id, line);
        this.#end(run, {
          ...emptyReport("finished", null),
          answer: text,
          workMs: this.#workMs(run),
          tokens: 64_000,
          files: { changed: ["notes.md"], more: 0 },
          remembered,
        });
      },
    };
  }

  #workMs(run: MockRun): number {
    return run.info.startedAt === null ? 0 : Math.max(0, this.#host.now() - run.info.startedAt);
  }

  /**
   * The run ends with its report; its turn, when it had one, ends with it. `read` when the person
   * ended it themselves.
   */
  #end(run: MockRun, report: DawgRunReport, read = false): void {
    const { session, turnId } = run;
    if (session !== null && turnId !== null) {
      session.player?.stop();
      const stopped = report.outcome === "stopped";
      session.emit("turn.finished", {
        turnId,
        stopReason: stopped ? "interrupted" : "completed",
        finalText: stopped ? null : report.answer,
        error: null,
        durationMs: this.#workMs(run),
      });
      session.emit("session.status", IDLE);
    }
    run.asking = null;
    this.#update(run, { status: "ended", endedAt: this.#host.now(), report, read });
    this.#showFor(run.info.dawgId);
    this.#soon(run.info.dawgId);
  }

  #markRead(run: MockRun): void {
    if (run.info.read === true) return;
    this.#update(run, { read: true });
    this.#showFor(run.info.dawgId);
  }

  #update(run: MockRun, changes: Partial<DawgRunInfo>): void {
    run.info = { ...run.info, ...changes };
    this.#tell(run);
  }

  #tell(run: MockRun): void {
    this.#host.tell(run.info.dawgId, { ...run.info });
  }

  /**
   * The dawg's line when no run of it is at work: why its messages wait, or that a report waits to
   * be read, by the newest unread one, as the engine says it.
   */
  #showFor(dawgId: string): void {
    const runs = this.#runs.get(dawgId) ?? [];
    const busy = runs.find(({ info }) => info.status === "working" || info.status === "waiting");
    if (busy !== undefined) return;
    const unread = runs
      .filter(({ info }) => info.status === "ended" && info.read === false)
      .sort((a, b) => (b.info.endedAt ?? 0) - (a.info.endedAt ?? 0))[0];
    const held = this.#held.get(dawgId);
    if (this.#host.paused(dawgId)) this.#host.show(dawgId, null);
    else if (held !== undefined && runs.some(({ info }) => info.status === "queued")) {
      this.#host.show(dawgId, ["resting", held]);
    } else if (unread === undefined) this.#host.show(dawgId, null);
    else if (unread.info.report?.outcome === "failed") {
      this.#host.show(dawgId, ["failed", MOCK_REPORT_LINES.couldNotFinish]);
    } else if (unread.info.report?.outcome === "limit") {
      this.#host.show(dawgId, ["finished", MOCK_REPORT_LINES.atALimit]);
    } else this.#host.show(dawgId, ["finished", MOCK_REPORT_LINES.toRead]);
  }
}
