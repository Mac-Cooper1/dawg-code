/**
 * `dawg dawgs send --wait` (Phase 6, milestone 19): leaves the message, waits for the run it becomes
 * to end, and prints its report in `dawg -p`'s output formats, with an exit code that says how it
 * ended.
 *
 * - **Whose run it is.** While the app, or `dawg dawgs host` in another terminal, runs the dawgs'
 *   work (it holds `dawgs/host.lock`, milestone 16), the run is its: this process reads what that one leaves on disk, and starts
 *   no model. With none, this process runs that one message itself (the engine's `runner.runOne`),
 *   with the model `dawg -p` would use. The inbox's lock settles it either way: whoever holds it runs
 *   the message, once, and the other waits for the report.
 * - **Nobody is asked here.** A run of another dawg-code waits on the person there, and this says so
 *   on standard error. In a run here each ask is refused at once, as `-p` refuses, and the report
 *   lists them.
 * - **Ctrl-C** stops waiting for another's run, which goes on; it stops a run here, whose report is
 *   then printed; and it takes back a message nobody has started on (review), also while the model
 *   here is still loading for it (second look).
 * - **Output.** Standard output has the result in the chosen format and nothing else: the last message
 *   (`text`), one object (`json`), or events and then the result (`stream-json`). The rest of the
 *   report goes to standard error with `text`. All of it is a model's words: written out, or in JSON
 *   as escapes.
 */
import {
  type DawgDesk,
  type DawgRecord,
  DESK,
  type Engine,
  HOSTING,
  queuedRun,
  type RanHere,
  SENDING,
  type StoredEvent,
} from "@dawg/engine";
import {
  type DawgHostKind,
  type DawgRunInfo,
  type EventPayload,
  events as schemas,
  type Usage,
  visibleLine,
  visibleText,
} from "@dawg/protocol";
import type { CliOptions, OutputFormat } from "./args.ts";
import { jsonText } from "./dawgs.ts";
import { printer } from "./dawgs-common.ts";
import { heldOnBattery } from "./dawgs-host.ts";
import { startsText } from "./dawgs-jobs.ts";
import { reportLines } from "./dawgs-runs.ts";
import { buildEngine } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";
import type { ModelSetup } from "./models.ts";
import { RunError } from "./session.ts";
import { searchFromEnvironment, startModels } from "./start.ts";
import { type Denial, resultLine, subtypeFor } from "./stream-result.ts";

type TurnFinished = EventPayload<"turn.finished">;
type RunEvents = ReturnType<DawgDesk["runEvents"]>;

/** How often the files are looked at. */
const LOOK_MS = 250;
/** A dawg-code that closed may be opening again (an update): this long before the run is taken on. */
const HOST_GONE_MS = 5000;
/** How often a message still in the inbox is looked at for why, and when its home is measured. */
const FIRST_WHY_MS = 1000;
const WHY_MS = 5000;
const ROOM_MS = 15_000;
/** Between two tries at an inbox another process is at work on. */
const AGAIN_MS = 1000;
/** Looks at a message in no inbox and with no report before it is said to be gone. */
const MISSING_LOOKS = 4;
/** Looks at an inbox whose holder may be starting this message, after Ctrl-C (10 seconds). */
const UNSURE_LOOKS = 40;

export interface WaitInput {
  desk: DawgDesk;
  record: DawgRecord;
  message: string;
  format: OutputFormat;
  /** The model's options, for a run here. */
  options: CliOptions;
  /** For tests. */
  hostGoneMs?: number;
  start?: (options: CliOptions, io: Io) => Promise<Here>;
  onBattery?: () => Promise<boolean | null>;
}

/** What the run's own events add to its report. */
interface Facts {
  end: TurnFinished | null;
  usage: Usage | null;
  denials: Denial[];
  inputs: Map<string, Record<string, unknown>>;
}

/** The engine a run here works in, and the model under it. */
export interface Here {
  engine: Engine;
  close(): Promise<void>;
}

async function startHere(options: CliOptions, io: Io): Promise<Here> {
  const log = (line: string) => void io.stderr.write(`${line}\n`);
  let models: ModelSetup | null = null;
  try {
    const started = await startModels(options, io, options.verbose ? log : () => {});
    models = started.models;
    const { paths } = started;
    const engine = buildEngine({
      options,
      paths,
      models,
      generateTitles: false,
      statusLine: false,
      // As `-p`: nothing may fire after the run ends.
      scheduling: false,
      search: await searchFromEnvironment(io.env, paths.dawgHome, log),
      env: io.env,
    });
    const setup = models;
    let closing: Promise<void> | null = null;
    return {
      engine,
      close() {
        closing ??= (async () => {
          await engine.close().catch(() => {});
          await setup.close();
        })();
        return closing;
      },
    };
  } catch (error) {
    await models?.close();
    throw error;
  }
}

function exitFor(run: DawgRunInfo): number {
  switch (run.report?.outcome) {
    case "finished":
      return EXIT.ok;
    case "needs-you":
      return EXIT.needsYou;
    case "limit":
      return EXIT.turnLimit;
    case "stopped":
      return EXIT.interrupted;
    default:
      return EXIT.error;
  }
}

/** How the wait ended, in `json` and `stream-json` (`wait`). */
type WaitEnd =
  /** The run ended, and this is its report. */
  | "report"
  /** Nothing was left in the inbox: it may not run now, no model could start, or it was stopped. */
  | "not-sent"
  /** Stopped waiting: the run goes on, or stays where it is. */
  | "left"
  /** Stopped waiting, and nobody had started it: it is out of the inbox again. */
  | "taken-back"
  /** It may not run here now; it waits in the inbox. */
  | "not-run"
  /** It is in no inbox and has no report: its dawg was deleted, or its file was removed. */
  | "gone"
  | "failed";

/** Leaves the message, waits for its report, and prints it. */
export async function sendAndWait(input: WaitInput, io: Io): Promise<number> {
  const { desk, record, format, options } = input;
  const start = input.start ?? startHere;
  const name = visibleLine(record.name, 80);
  const log = printer(io.stderr);
  const line = (value: unknown) => void io.stdout.write(`${jsonText(value, 0)}\n`);
  const facts: Facts = { end: null, usage: null, denials: [], inputs: new Map() };

  let here: Here | null = null;
  /** The model here is starting, for a message whose host has gone; null before and after. */
  let loading: Promise<void> | null = null;
  let noModel: { error: unknown } | null = null;
  /** The run as it was last seen; null until its message is left. */
  let last: DawgRunInfo | null = null;
  let running: Promise<void> | null = null;
  /** What became of `running`, once it is over. */
  let ran: RanHere | null = null;
  let failure: { error: unknown } | null = null;
  /** The inbox is this process's, and the message is being run. */
  let startedHere = false;
  /** And was, when the run ended here. */
  let workedHere = false;
  let signalled: "SIGINT" | "SIGTERM" | null = null;
  /** The message is being written to the inbox: a signal waits for that, then takes it back. */
  let leaving = false;
  let printed = false;

  /** The one value of `json`, and the last of `stream-json`, when there is no report to print. */
  const value = (wait: WaitEnd, why: string) => {
    if (printed || format === "text") return;
    printed = true;
    const stopped = wait === "left" || wait === "taken-back" || signalled !== null;
    line(resultOf(last, facts, format, { wait, why, stopped }));
  };
  /** Ends the wait with no report: said on standard error, and as the value. */
  const finish = (wait: WaitEnd, why: string, code: number): number => {
    log(why);
    value(wait, why);
    return signalled === "SIGTERM" ? EXIT.terminated : code;
  };
  const refuse = (why: string, code: number) =>
    finish("not-sent", `dawg dawgs send: ${SENDING.notSent(why)}`, code);

  // A pause ends early for what happened since: once for each time, so no loop runs unpaused.
  let nudged = false;
  let wake: (() => void) | null = null;
  const nudge = () => {
    nudged = true;
    wake?.();
  };
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wake = null;
        nudged = false;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = done;
      if (nudged) done();
    });

  const stopSignals = io.onSignal((signal) => {
    const code = signal === "SIGTERM" ? EXIT.terminated : EXIT.interrupted;
    // Before the message is left there is nothing to stop; a second signal never waits.
    if (signalled !== null || (last === null && !leaving)) {
      signalled ??= signal;
      if (last === null) value("not-sent", SENDING.interrupted);
      else value("left", SENDING.atOnce);
      io.exitNow(code);
    }
    signalled = signal;
    if (startedHere || loading !== null) log(SENDING.stopping);
    nudge();
  });
  // The terminal closing closes a run here as quitting does; another's goes on.
  const offHangup = io.onHangup?.(async () => here?.close());

  try {
    const when = await desk.startsWhen(record);
    if (when.kind !== "host" && when.kind !== "no-host") {
      return refuse(startsText(name, when), EXIT.error);
    }
    // The model comes first, so that one that cannot start leaves nothing in the inbox.
    if (when.kind === "no-host") {
      try {
        here = await start(options, io);
      } catch (error) {
        if (!(error instanceof RunError)) throw error;
        return refuse(error.message, error.exitCode);
      }
    }
    leaving = true;
    const message = await desk.inbox.leave(record.id, input.message, { cause: "send", from: null });
    const runId = message.id;
    last = queuedRun(record.id, message);

    let events: RunEvents | null = null;
    let shown = "";
    let seq = 0;
    /** The run as it is now: told once each time it changes, with what its session did. */
    const follow = async (run: DawgRunInfo) => {
      last = run;
      if (run.sessionId !== null) {
        events ??= desk.runEvents(record.id, run.sessionId);
        let more = await events.look();
        while (more.length > 0) {
          for (const event of more) {
            note(facts, event);
            if (format === "stream-json") line(event);
          }
          more = await events.look();
        }
      }
      const now = `${run.status} ${run.sessionId ?? ""}`;
      if (now === shown || format !== "stream-json") return;
      shown = now;
      seq += 1;
      const payload = { dawgId: record.id, seq, time: Date.now(), run };
      line({ event: "dawg.run.updated", payload });
    };
    const report = () => desk.runEnded(record.id, runId, message.sentAt);
    /** Begins to run the message here. Never while one such try is under way. */
    const runHere = (engine: Engine) => {
      running = engine.runner
        .runOne(record.id, runId, () => {
          startedHere = true;
          workedHere = true;
          log(SENDING.worksHere(name));
        })
        .then(
          (result) => {
            ran = result;
          },
          (error: unknown) => {
            failure = { error };
          },
        )
        .then(nudge);
    };

    /**
     * Second look: starts the model here while the loop goes on, so Ctrl-C is heard meanwhile, and a
     * host that opens is given the message.
     */
    const load = () => {
      loading = start(options, io)
        .then(
          (opened) => {
            here = opened;
          },
          (error: unknown) => {
            noModel = { error };
          },
        )
        .then(() => {
          loading = null;
          nudge();
        });
    };

    const started = Date.now();
    let hostSeen = when.kind === "host" ? started : null;
    /** Who hosted last, for when it is gone. */
    let hostBy: DawgHostKind = when.kind === "host" ? when.by : "app";
    /** The host it was said to wait for, and whether another terminal was. */
    let saidHost: number | null = null;
    let saidOther = false;
    let retryAt = 0;
    let whyAt = started + FIRST_WHY_MS;
    let roomLooked = false;
    let said = "";
    let needed: string | null = null;
    let missing = 0;
    let unsure = 0;

    // One look, then a pause, each time round: every way on goes through the pause at its end.
    for (; ; await pause(LOOK_MS)) {
      const ended = await report();
      if (ended !== null) {
        await follow(ended);
        print(ended, facts, format, io);
        printed = true;
        if (workedHere) await sayHandedOn(desk, ended, message.sentAt, name, log);
        return signalled === "SIGTERM" ? EXIT.terminated : exitFor(ended);
      }
      const lost = failure as { error: unknown } | null;
      if (lost !== null) throw lost.error;
      const result = ran as RanHere | null;
      if (result !== null) {
        ran = null;
        running = null;
        startedHere = false;
        if (result.kind === "waits") {
          const why = `dawg dawgs send: ${SENDING.heldBack(result.why)}`;
          return finish("not-run", why, EXIT.error);
        }
        // Another process is at work on this inbox, or took this message: its report comes.
        if (result.kind === "elsewhere") retryAt = Date.now() + AGAIN_MS;
      }

      const now = await desk.runWaiting(record.id, runId);
      if (now === null) {
        // Its report is written before its message goes, so the next look finds it, if there is one.
        missing += 1;
        if (missing < MISSING_LOOKS || running !== null) continue;
        return finish("gone", `dawg dawgs send: ${SENDING.gone(name)}`, EXIT.error);
      }
      missing = 0;
      // A run here holds its own inbox, which the files alone do not tell from nobody.
      const mine = startedHere && now.run.sessionId !== null && now.run.status === "queued";
      await follow(mine ? { ...now.run, status: "working" } : now.run);
      const host = await desk.host();
      if (!startedHere && now.needs !== null && now.needs !== needed) {
        const { needsYou, needsYouInApp } = SENDING;
        log((host?.by === "terminal" ? needsYouInApp : needsYou)(name, now.needs));
      }
      needed = now.needs;

      if (signalled !== null) {
        if (startedHere) {
          // Its report comes next, as stopped.
          await here?.engine.runner.stop(record.id, runId);
          continue;
        }
        if (host !== null) {
          const why =
            now.run.status === "queued"
              ? SENDING.leftQueued(name, HOSTING.whoIs(host.by), runId)
              : SENDING.leftWaiting(name, runId);
          return finish("left", why, EXIT.interrupted);
        }
        const back = await desk.inbox.takeBack(record.id, runId);
        if (back === "taken") {
          return finish("taken-back", SENDING.takenBack(name), EXIT.interrupted);
        }
        if (back === "started") {
          if ((await report()) !== null || startedHere) continue;
          const held = (await desk.inbox.holder(record.id)) !== null;
          const why = held ? SENDING.leftWaiting(name, runId) : SENDING.leftStarted(name, runId);
          return finish("left", why, EXIT.interrupted);
        }
        unsure += 1;
        if (unsure < UNSURE_LOOKS) continue;
        return finish("left", SENDING.leftInInbox(name, runId), EXIT.interrupted);
      }
      if (running !== null) continue;

      if (host !== null) {
        hostSeen = Date.now();
        hostBy = host.by;
        if (saidHost !== host.pid) {
          log(SENDING.waitsForHost(name, HOSTING.whoIs(host.by), host.pid));
        }
        saidHost = host.pid;
      }
      const gone =
        host === null &&
        (hostSeen === null || Date.now() - hostSeen > (input.hostGoneMs ?? HOST_GONE_MS));
      if (gone && Date.now() >= retryAt) {
        const ready = here as Here | null;
        const failed = noModel as { error: unknown } | null;
        if (ready !== null) runHere(ready.engine);
        else if (failed !== null) {
          // No model can start here: the message stays where it is.
          const { error } = failed;
          if (!(error instanceof RunError)) throw error;
          const why = `dawg dawgs send: ${SENDING.heldBack(error.message.replace(/\.$/, ""))}`;
          return finish("not-run", why, error.exitCode);
        } else if (loading === null) {
          log(SENDING.hostGone[hostBy]);
          load();
        }
      } else if (result?.kind === "elsewhere" && !saidOther && now.run.sessionId === null) {
        saidOther = true;
        log(SENDING.waitsForOther(name));
      } else if (now.run.status === "queued" && Date.now() >= whyAt) {
        // Still there: why, when it is not just its turn to come.
        whyAt = Date.now() + WHY_MS;
        const stored = await desk.store.get(record.id).catch(() => null);
        const why = stored === null ? null : await desk.startsWhen(stored.record);
        let words = why === null || why.kind.endsWith("host") ? "" : startsText(name, why);
        // Milestone 16: whoever hosts starts nothing by itself on battery. A run here is the person's
        // own doing, and starts all the same.
        if (why?.kind === "host" && (await heldOnBattery(desk.dataRoot, input.onBattery))) {
          words = DESK.starts.onBattery;
        }
        if (words === "" && !roomLooked && Date.now() - started > ROOM_MS && stored !== null) {
          roomLooked = true;
          words = (await desk.noRoom(stored.record)) ?? "";
        }
        if (words !== "" && words !== said) log(SENDING.stillWaits(name, words));
        said = words;
      }
    }
  } catch (error) {
    value("failed", error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    // One still loading is not waited for: it ends with the process, as `-p`'s does at Ctrl-C.
    const late = loading as Promise<void> | null;
    if (late === null) await here?.close();
    else void late.then(() => here?.close()).catch(() => {});
    offHangup?.();
    stopSignals();
  }
}

/**
 * Review: work a run here handed to a teammate without waiting stays in the teammate's inbox: this
 * process runs its one message alone. Said, unless somebody runs the dawgs' work now.
 */
async function sayHandedOn(
  desk: DawgDesk,
  run: DawgRunInfo,
  since: number,
  name: string,
  log: (line: string) => void,
): Promise<void> {
  if (run.sessionId === null || (await desk.host()) !== null) return;
  for (const teammate of await desk.handedOn(run.sessionId, since)) {
    log(SENDING.handedOn(visibleLine(teammate.name, 80), name));
  }
}

/**
 * Keeps of a run's events what its result has beside the report. The log is a file like any other:
 * an event that is not as the protocol has it counts for nothing.
 */
function note(facts: Facts, { event, payload }: StoredEvent): void {
  switch (event) {
    case "turn.finished": {
      const read = schemas["turn.finished"].safeParse(payload);
      if (read.success) facts.end = read.data;
      break;
    }
    case "usage.updated": {
      const read = schemas["usage.updated"].safeParse(payload);
      if (read.success) facts.usage = read.data.usage;
      break;
    }
    case "tool.started": {
      const read = schemas["tool.started"].safeParse(payload);
      if (read.success) facts.inputs.set(read.data.toolCallId, read.data.input);
      break;
    }
    case "tool.finished": {
      const read = schemas["tool.finished"].safeParse(payload);
      if (!read.success || read.data.outcome !== "denied") break;
      const { toolCallId, toolName } = read.data;
      const input = facts.inputs.get(toolCallId) ?? {};
      facts.denials.push({ tool_name: toolName, tool_use_id: toolCallId, tool_input: input });
      break;
    }
  }
}

/** The report in the chosen format. */
function print(run: DawgRunInfo, facts: Facts, format: OutputFormat, io: Io): void {
  if (format !== "text") {
    io.stdout.write(`${jsonText(resultOf(run, facts, format, { wait: "report" }), 0)}\n`);
    return;
  }
  // The whole of what it said last: a report keeps the first 8,000 characters.
  const answer = facts.end?.finalText ?? run.report?.answer ?? "";
  if (answer.trim() !== "") io.stdout.write(`${visibleText(answer.trimEnd())}\n`);
  for (const line of reportLines(run)) printer(io.stderr)(line);
}

/**
 * The result as `-p` shapes it, with how the run ended, the run itself and how the wait ended. With
 * no report, the run is as it stands: null when nothing was sent.
 */
function resultOf(
  run: DawgRunInfo | null,
  facts: Facts,
  format: "json" | "stream-json",
  how: { wait: WaitEnd; why?: string; stopped?: boolean },
): Record<string, unknown> {
  const { end, usage, denials } = facts;
  const report = run?.report ?? null;
  const outcome = report?.outcome ?? null;
  const done = outcome === "finished" || outcome === "needs-you";
  const atTurnLimit = report?.limit === "requestsPerRun";
  const answer = report === null ? "" : (end?.finalText ?? report.answer ?? "");
  const why = how.why ?? report?.why ?? null;
  const startedAt = run?.startedAt ?? null;
  const endedAt = run?.endedAt ?? null;
  const durationMs = startedAt === null || endedAt === null ? 0 : Math.max(0, endedAt - startedAt);
  const theirs = { outcome, limit: report?.limit ?? null, run, wait: how.wait };
  if (format === "stream-json") {
    const zero = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    const result = resultLine({
      sessionId: run?.sessionId ?? "",
      end: done || atTurnLimit ? end : null,
      output: done ? answer : null,
      failure: done || atTurnLimit ? null : (why ?? SENDING.noReason),
      model: null,
      contextWindow: usage?.contextWindow ?? 0,
      before: zero,
      after: usage?.totals ?? zero,
      durationMs,
      denials,
      maxTurns: null,
    });
    return { ...result, ...theirs };
  }
  const stopReason = done
    ? "completed"
    : atTurnLimit
      ? "turn_limit"
      : outcome === "limit" || outcome === "stopped" || how.stopped === true
        ? "interrupted"
        : "error";
  return {
    type: "result",
    subtype: subtypeFor(stopReason, undefined),
    result: answer,
    stopReason,
    isError: !done,
    error: end?.error ?? null,
    sessionId: run?.sessionId ?? null,
    turnId: end?.turnId ?? null,
    numRequests: usage?.totals.requests ?? 0,
    durationMs,
    usage,
    ...theirs,
    // Why there is no report, or why the run ended as it did.
    why,
  };
}
