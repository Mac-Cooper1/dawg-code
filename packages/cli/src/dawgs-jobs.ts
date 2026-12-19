/**
 * `dawg dawgs jobs <handle> [pause|resume|rm|run <id>]` (Phase 6, milestone 19): a dawg's jobs, as the
 * app's Jobs view lists and changes them, with no engine. `run` leaves a run in the dawg's inbox, as
 * the app's Run now does, and says when it starts. What a job does changes only in a chat with the
 * dawg, on its card, as making one does (milestone 15).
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

function jobLines(job: DawgJob): string[] {
  const { id, name, mode } = job;
  // `when` is a job's schedule in words; one that starts on an event says that here instead.
  const when = job.schedule;
  const next = job.paused ? DESK.pausedJob : DESK.next(timeText(job.nextAt));
  const { lastRun, caughtUp } = job;
  return [
    DESK.jobRow({ id, name, when, next, mode }),
    `    ${DESK.jobAsks(job.prompt)}`,
    `    ${lastRun === null ? DESK.neverRan : DESK.lastRun(lastRun.runId, lastRun)}`,
    ...(caughtUp === null ? [] : [`    ${DESK.caughtUp(caughtUp.missed)}`]),
  ];
}

async function list(desk: DawgDesk, record: DawgRecord, io: Io, json: boolean): Promise<number> {
  const out = printer(io.stdout);
  const raw = (text: string) => void io.stdout.write(`${text}\n`);
  const { jobs, problem } = await desk.jobList(record.id);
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
    if (action === undefined || wanted === undefined) return await list(desk, record, io, json);

    const dawgName = visibleLine(record.name);
    const { id, job } = await desk.findJob(record.id, wanted);
    const { name } = job;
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
        const run = await desk.jobs.runNow(record.id, id);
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
        await desk.jobs.remove(record.id, id);
        if (json) raw(jsonText({ deleted: { id, name } }));
        else out(DESK.jobDeleted(name));
        await warnWaiting();
        return EXIT.ok;
      }
      default: {
        const paused = action === "pause";
        const changed = await desk.jobs.update(record.id, id, { paused });
        if (json) raw(jsonText({ job: await now() }));
        else if (paused) out(DESK.jobPaused(name));
        else out(DESK.jobResumed(name, timeText(changed.nextFireAt)));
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
