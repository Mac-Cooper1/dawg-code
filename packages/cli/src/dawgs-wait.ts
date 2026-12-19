/**
 * `dawg dawgs send --wait` (Phase 6, milestone 19): leaves the message, waits for the run it becomes
 * to end, and prints its report in `dawg -p`'s output formats, with an exit code that says how it
 * ended.
 *
 * - **Whose run it is.** While a dawg-code that runs the dawgs' work is open (it holds
 *   `dawgs/host.lock`), the run is its: this process reads what that one leaves on disk, and starts
 *   no model. With none, this process runs that one message itself (the engine's `runner.runOne`),
 *   with the model `dawg -p` would use. The inbox's lock settles it either way: whoever holds it runs
 *   the message, once, and the other waits for the report.
 * - **Nobody is asked here.** A run of another dawg-code waits on the person there, and this says so
 *   on standard error. In a run here each ask is refused at once, as `-p` refuses, and the report
 *   lists them.
 * - **Ctrl-C** stops waiting for another's run, which goes on; it stops a run here, whose report is
 *   then printed.
 * - **Output.** Standard output has the result in the chosen format and nothing else: the last message
 *   (`text`), one object (`json`), or events and then the result (`stream-json`). The rest of the
 *   report goes to standard error with `text`. All of it is a model's words: written out, or in JSON
 *   as escapes.
 */
import {
  type DawgDesk,
  DawgError,
  type DawgRecord,
  type Engine,
  SENDING,
  type StoredEvent,
} from "@dawg/engine";
import {
  type DawgRunInfo,
  type EventPayload,
  events as schemas,
  type Usage,
  visibleLine,
  visibleText,
} from "@dawg/protocol";
import type { CliOptions, OutputFormat } from "./args.ts";
import { jsonText } from "./dawgs.ts";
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
const WHY_MS = 5000;
const ROOM_MS = 15_000;
/** Between two tries at an inbox another process is at work on. */
const AGAIN_MS = 1000;

export interface WaitInput {
  desk: DawgDesk;
  record: DawgRecord;
  message: string;
  format: OutputFormat;
  /** The model's options, for a run here. */
  options: CliOptions;
  /** For tests. */
  hostGoneMs?: number;
}

/** What the run's own events add to its report. */
interface Facts {
  end: TurnFinished | null;
  usage: Usage | null;
  denials: Denial[];
  inputs: Map<string, Record<string, unknown>>;
}

/** The engine a run here works in, and the model under it. */
interface Here {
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

/** Leaves the message and waits for its report. Throws a refusal before anything is left. */
export async function sendAndWait(input: WaitInput, io: Io): Promise<number> {
  const { desk, record, format, options } = input;
  const name = visibleLine(record.name, 80);
  const log = (line: string) => void io.stderr.write(`${line}\n`);
  const line = (value: unknown) => void io.stdout.write(`${jsonText(value, 0)}\n`);

  const when = await desk.startsWhen(record);
  if (when.kind !== "host" && when.kind !== "no-host") {
    throw new DawgError("InvalidState", SENDING.notSent(startsText(name, when)));
  }

  let here: Here | null = null;
  let left: { id: string; sentAt: number } | null = null;
  let running: ReturnType<Engine["runner"]["runOne"]> | null = null;
  let signalled: "SIGINT" | "SIGTERM" | null = null;
  let wake = () => {};
  const stopSignals = io.onSignal((signal) => {
    const code = signal === "SIGTERM" ? EXIT.terminated : EXIT.interrupted;
    // Before the message is left there is nothing to stop; a second signal never waits.
    if (signalled !== null || left === null) io.exitNow(code);
    signalled = signal;
    if (running !== null) log(SENDING.stopping);
    wake();
  });
  // The terminal closing closes a run here as quitting does; another's goes on.
  const offHangup = io.onHangup?.(async () => here?.close());
  /** Waits a while, or until a signal. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
      if (signalled !== null) wake();
    });
  const exited = (code: number) => (signalled === "SIGTERM" ? EXIT.terminated : code);

  try {
    // The model comes first, so that one that cannot start leaves nothing in the inbox.
    if (when.kind === "no-host") here = await startHere(options, io);
    const message = await desk.inbox.leave(record.id, input.message, { cause: "send", from: null });
    left = message;
    const runId = message.id;

    const facts: Facts = { end: null, usage: null, denials: [], inputs: new Map() };
    let events: RunEvents | null = null;
    let shown = "";
    let seq = 0;
    /** The run as it is now: told once each time it changes, with what its session did. */
    const follow = async (run: DawgRunInfo) => {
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

    const started = Date.now();
    let hostSeen = when.kind === "host" ? started : null;
    let host = hostSeen === null ? null : await desk.host();
    if (here !== null) log(SENDING.worksHere(name));
    else log(SENDING.waitsForHost(name, host?.pid ?? 0));
    let retryAt = 0;
    let whyAt = started + WHY_MS;
    let roomLooked = false;
    let said = "";
    let needed: string | null = null;

    for (;;) {
      const ended = await desk.runEnded(record.id, runId, message.sentAt);
      if (ended !== null) {
        await follow(ended);
        print(ended, facts, format, io);
        return exited(exitFor(ended));
      }
      const now = await desk.runWaiting(record.id, runId);
      if (now === null) {
        // Its report may have been written, and its message gone, since the look above.
        if ((await desk.runEnded(record.id, runId, message.sentAt)) !== null) continue;
        if (running !== null) {
          await pause(LOOK_MS);
          if (signalled === null) continue;
        }
        log(`dawg dawgs send: ${SENDING.gone(name)}`);
        return exited(EXIT.error);
      }
      // A run here holds its own inbox, which the files alone do not tell from nobody.
      const mine = running !== null && now.run.sessionId !== null && now.run.status === "queued";
      await follow(mine ? { ...now.run, status: "working" } : now.run);
      if (running === null && now.needs !== null && now.needs !== needed) {
        log(SENDING.needsYou(name, now.needs));
      }
      needed = now.needs;

      if (signalled !== null) {
        // A run here, or a message nobody has taken yet when nobody else will: it stops.
        const stopped = here !== null && (await here.engine.runner.stop(record.id, runId));
        if (stopped || running !== null) {
          await Promise.race([running, new Promise((resolve) => setTimeout(resolve, LOOK_MS))]);
          continue;
        }
        log(SENDING.leftWaiting(name, runId));
        return exited(EXIT.interrupted);
      }

      if (running === null) {
        host = await desk.host();
        if (host !== null) hostSeen = Date.now();
        const gone =
          host === null &&
          (hostSeen === null || Date.now() - hostSeen > (input.hostGoneMs ?? HOST_GONE_MS));
        if (gone && Date.now() >= retryAt) {
          if (here === null) {
            log(SENDING.hostGone);
            try {
              here = await startHere(options, io);
            } catch (error) {
              // No model can start here: the message stays where it is.
              if (!(error instanceof RunError)) throw error;
              log(`dawg dawgs send: ${SENDING.heldBack(error.message.replace(/\.$/, ""))}`);
              return exited(error.exitCode);
            }
            log(SENDING.worksHere(name));
          }
          running = here.engine.runner.runOne(record.id, runId);
          void running.catch(() => {}).then(() => wake());
        } else if (now.run.status === "queued" && Date.now() >= whyAt) {
          // Still there: why, when it is not just its turn to come.
          whyAt = Date.now() + WHY_MS;
          const stored = await desk.store.get(record.id).catch(() => null);
          const why = stored === null ? null : await desk.startsWhen(stored.record);
          let words = why === null || why.kind.endsWith("host") ? "" : startsText(name, why);
          if (words === "" && !roomLooked && Date.now() - started > ROOM_MS && stored !== null) {
            roomLooked = true;
            words = (await desk.noRoom(stored.record)) ?? "";
          }
          if (words !== "" && words !== said) log(SENDING.stillWaits(name, words));
          if (words !== "") said = words;
        }
      }
      if (running !== null) {
        const ran = await Promise.race([running, pause(LOOK_MS).then(() => null)]);
        if (ran === null || ran.kind === "ended") continue;
        running = null;
        if (ran.kind === "waits") {
          log(`dawg dawgs send: ${SENDING.heldBack(ran.why)}`);
          return exited(EXIT.error);
        }
        // Another process is at work on this inbox, or took this message: its report comes.
        retryAt = Date.now() + AGAIN_MS;
      }
      await pause(LOOK_MS);
    }
  } finally {
    await here?.close();
    offHangup?.();
    stopSignals();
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
  const { report } = run;
  const { end, usage, denials } = facts;
  const outcome = report?.outcome ?? "failed";
  const done = outcome === "finished" || outcome === "needs-you";
  // The whole of what it said last: a report keeps the first 8,000 characters.
  const answer = end?.finalText ?? report?.answer ?? "";
  if (format === "text") {
    if (answer.trim() !== "") io.stdout.write(`${visibleText(answer.trimEnd())}\n`);
    for (const line of reportLines(run)) io.stderr.write(`${line}\n`);
    return;
  }
  const durationMs =
    run.startedAt === null || run.endedAt === null ? 0 : Math.max(0, run.endedAt - run.startedAt);
  const atTurnLimit = report?.limit === "requestsPerRun";
  if (format === "stream-json") {
    const zero = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    const result = resultLine({
      sessionId: run.sessionId ?? "",
      end: done || atTurnLimit ? end : null,
      output: done ? answer : null,
      failure: done || atTurnLimit ? null : (report?.why ?? SENDING.noReason),
      model: null,
      contextWindow: usage?.contextWindow ?? 0,
      before: zero,
      after: usage?.totals ?? zero,
      durationMs,
      denials,
      maxTurns: null,
    });
    io.stdout.write(`${jsonText({ ...result, outcome, limit: report?.limit ?? null, run }, 0)}\n`);
    return;
  }
  const stopReason = done
    ? "completed"
    : atTurnLimit
      ? "turn_limit"
      : outcome === "failed"
        ? "error"
        : "interrupted";
  const result = {
    type: "result",
    subtype: subtypeFor(stopReason, undefined),
    result: answer,
    stopReason,
    isError: !done,
    error: end?.error ?? null,
    sessionId: run.sessionId,
    turnId: end?.turnId ?? null,
    numRequests: usage?.totals.requests ?? 0,
    durationMs,
    usage,
    // What a dawg's run has beside a `-p` run: how it ended, and its whole report.
    outcome,
    limit: report?.limit ?? null,
    run,
  };
  io.stdout.write(`${jsonText(result, 0)}\n`);
}
