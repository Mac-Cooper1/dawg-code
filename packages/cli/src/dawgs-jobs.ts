/**
 * `dawg dawgs jobs <handle> [pause|resume|rm|run <id>]` (Phase 6, milestone 19): a dawg's jobs, as the
 * app's Jobs view lists and changes them, with no engine. `run` leaves a run in the dawg's inbox, as
 * the app's Run now does, and says when it starts. What a job does changes only in a chat with the
 * dawg, on its card, as making one does (milestone 15).
 *
 * Milestone 18: one that starts on an event says what in place of a schedule, whole, and who watches
 * for it: never this command. Whoever does (the app, or `dawg dawgs host`) reads the jobs each
 * second, so pausing or deleting one here stops its watch command there, and resuming it starts it.
 */
import {
  type DawgDesk,
  type DawgRecord,
  DESK,
  HOSTING,
  JOBS_HELP,
  type StartsWhen,
  TERMINAL,
} from "@dawg/engine";
import { type DawgJob, visibleLine } from "@dawg/protocol";
import { type Ask, jsonText, terminalAsk, UsageError } from "./dawgs.ts";
import { deskOf, failed, printer, timeText, wordsOf } from "./dawgs-common.ts";
import { heldOnBattery } from "./dawgs-host.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

const ACTIONS: ReadonlySet<string> = new Set(["pause", "resume", "rm", "run"]);

/** When a run left in a dawg's inbox now starts, in words. */
export function startsText(name: string, when: StartsWhen): string {
  const { starts } = DESK;
  switch (when.kind) {
    case "host":
      return starts.host(name, HOSTING.whoIs(when.by));
    case "no-host":
      return starts.noHost;
    case "paused":
      return starts.paused(name);
    case "all-paused":
      return starts.allPaused;
    case "day-limit":
      return starts.dayLimit(when.why);
    case "settings":
      return starts.settings(when.file, when.problem);
  }
}

/** What starts a job that starts on an event, and who watches for it. */
function eventLines({ event, why, lastFiredAt }: NonNullable<DawgJob["trigger"]>): string[] {
  const { label, lines } = DESK.event(event);
  const [first = "", ...rest] = lines;
  return [
    // A command of several lines stands under its own line, so none passes for another's.
    ...(rest.length === 0
      ? [`    ${label}: ${first}`]
      : [`    ${label}:`, ...lines.map((line) => `      ${line}`)]),
    ...(why === null ? [] : [`    ${visibleLine(why, 4096)}`]),
    `    ${DESK.startedByItself(lastFiredAt === null ? null : timeText(lastFiredAt))}`,
  ];
}

function jobLines(job: DawgJob): string[] {
  const { id, name, mode, trigger } = job;
  // A job's schedule in words, or (milestone 18) what it starts on: "when something changes in …".
  const when = job.schedule;
  const next = job.paused
    ? DESK.pausedJob
    : trigger === undefined
      ? DESK.next(timeText(job.nextAt))
      : null;
  const { lastRun, caughtUp } = job;
  return [
    DESK.jobRow({ id, name, when, next, mode }),
    ...(trigger === undefined ? [] : eventLines(trigger)),
    `    ${DESK.jobAsks(job.prompt)}`,
    `    ${lastRun === null ? DESK.neverRan : DESK.lastRun(lastRun.runId, lastRun)}`,
    ...(caughtUp === null ? [] : [`    ${DESK.caughtUp(caughtUp.missed)}`]),
  ];
}

async function list(
  desk: DawgDesk,
  record: DawgRecord,
  io: Io,
  json: boolean,
  heldBack: () => Promise<boolean>,
): Promise<number> {
  const out = printer(io.stdout);
  const raw = (text: string) => void io.stdout.write(`${text}\n`);
  let { jobs, problem } = await desk.jobList(record.id);
  // The Mac's power is asked only where it says something of a job.
  if (jobs.some((job) => job.trigger !== undefined && !job.paused) && (await heldBack())) {
    ({ jobs, problem } = await desk.jobList(record.id, { onBattery: true }));
  }
  if (json) {
    raw(jsonText({ jobs, problem }));
    return problem === null ? EXIT.ok : EXIT.error;
  }
  if (problem !== null) {
    io.stderr.write(`dawg dawgs jobs: ${visibleLine(problem, 4096)}\n`);
    return EXIT.error;
  }
  if (jobs.length === 0) out(DESK.noJobs(visibleLine(record.name)));
  for (const job of jobs) for (const line of jobLines(job)) out(line);
  return EXIT.ok;
}

export async function runDawgsJobs(
  argv: readonly string[],
  io: Io,
  deps: { ask?: Ask | null; onBattery?: () => Promise<boolean | null> } = {},
): Promise<number> {
  const out = printer(io.stdout);
  const raw = (text: string) => void io.stdout.write(`${text}\n`);
  let closeTerminal = () => {};
  try {
    const { words, flags } = wordsOf(argv, { flags: ["--yes"] });
    if (flags.has("--help")) {
      io.stdout.write(JOBS_HELP);
      return EXIT.ok;
    }
    const json = flags.has("--json");
    const [handle, action, wanted, ...more] = words;
    if (handle === undefined) throw new UsageError(TERMINAL.nameHandle("jobs"));
    if (action !== undefined && !ACTIONS.has(action)) {
      throw new UsageError(DESK.jobAction(visibleLine(action, 40)));
    }
    if (flags.has("--yes") && action !== "rm") {
      throw new UsageError(TERMINAL.optionNotHere("--yes", `jobs ${action ?? ""}`.trim()));
    }
    if (action !== undefined && (wanted === undefined || more.length > 0)) {
      throw new UsageError(DESK.jobWhat);
    }
    const desk = deskOf(io);
    const { record } = await desk.usable(handle);
    /** "Pause on battery" holds back the process that does the dawgs' work, when one does. */
    const heldBack = async () =>
      (await desk.host()) !== null && (await heldOnBattery(desk.dataRoot, deps.onBattery));
    if (action === undefined || wanted === undefined) {
      return await list(desk, record, io, json, heldBack);
    }

    const dawgName = visibleLine(record.name);
    const { id, name } = await desk.findJob(record.id, wanted);
    /** The job as it is now, for `--json`. */
    const now = async () =>
      (await desk.jobList(record.id)).jobs.find((one) => one.id === id) ?? null;
    const warnWaiting = async () => {
      if (await desk.jobStillWaits(record.id, id)) {
        io.stderr.write(`${DESK.stillWaits(dawgName)}\n`);
      }
    };
    switch (action) {
      case "run": {
        const run = await desk.runJob(record.id, id);
        if (json) raw(jsonText({ run }));
        else {
          out(DESK.jobLeft(name, run.runId));
          const when = await desk.startsWhen(record);
          const held = when.kind === "host" && (await heldOnBattery(desk.dataRoot, deps.onBattery));
          out(held ? DESK.starts.onBattery : startsText(dawgName, when));
        }
        return EXIT.ok;
      }
      case "rm": {
        if (!flags.has("--yes")) {
          const terminal = json || deps.ask !== undefined ? null : terminalAsk(io);
          closeTerminal = terminal?.close ?? closeTerminal;
          const ask = json ? null : deps.ask === undefined ? (terminal?.ask ?? null) : deps.ask;
          if (ask === null) throw new UsageError(DESK.needsYes);
          const answer = await ask(TERMINAL.askDelete(visibleLine(name, 64)));
          if (answer === null || !/^y(es)?$/i.test(answer.trim())) {
            out(TERMINAL.notDeleted);
            return EXIT.ok;
          }
        }
        await desk.removeJob(record.id, id);
        if (json) raw(jsonText({ deleted: { id, name } }));
        else out(DESK.jobDeleted(name));
        await warnWaiting();
        return EXIT.ok;
      }
      default: {
        const paused = action === "pause";
        const { nextAt } = await desk.pauseJob(record.id, id, paused);
        if (json) raw(jsonText({ job: await now() }));
        else if (paused) out(DESK.jobPaused(name));
        else if (nextAt !== null) out(DESK.jobResumed(name, timeText(nextAt)));
        else out(DESK.triggerResumed(name, await desk.watchedBy(record, await heldBack())));
        if (paused) await warnWaiting();
        return EXIT.ok;
      }
    }
  } catch (error) {
    return failed("jobs", io, error);
  } finally {
    closeTerminal();
  }
}
