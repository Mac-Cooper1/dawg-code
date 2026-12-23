/**
 * Jobs in the mock engine (Phase 6, milestone 15): `dawg.jobs`, `dawg.job.update`,
 * `dawg.job.remove`, `dawg.job.run` and `dawg.jobsChanged`, from memory, and the card a dawg raises
 * in a chat when it is asked for something on a schedule, so the Jobs view and the card can be seen
 * and tested without a model:
 *
 * - In a dawg's chat, a message that asks for something "every Monday", "every morning", "every
 *   day" (or two hours, for a schedule the editor offers as five fields) gets the approved mockup's
 *   answer and a job card: `CronCreate` with `durable: true`, carrying the whole job. "hidden" in
 *   the message puts a character that hides text in the name, written out on the card; "change the
 *   job" asks to change what the dawg's first job does (`replaces`).
 * - Only the person's yes makes it: the name is checked as the engine checks a dawg's, and one it
 *   refuses is an `InvalidParams` error naming `name`, the card staying open. A no makes nothing.
 * - "Run now" leaves a run in the dawg's inbox through the mock's runner (dawg-runs.ts), which
 *   works and reports as any; a run of it still waiting is given again, not a second.
 * - The team "alone" starts with the mockup's jobs: Rex's three and Moose's one.
 *
 * Jobs do not fire on their schedules here: "Run now" stands in. No Node APIs (the mock runs in a
 * browser tab too).
 *
 * Milestone 18: a message that names an event ("when something changes in ~/notes", "when a build
 * fails", "when the checks on pull request 12 change") asks for a job that starts on it, on the same
 * card, and Biscuit starts with one of each kind (./dawg-triggers.ts).
 */
import {
  checkDawgLine,
  DAWG_JOB_LIMITS,
  type DawgJob,
  DawgJobAnswerSchema,
  type DawgJobAsk,
  type DawgRunInfo,
  type DawgRunReport,
  ErrorCodes,
  type MethodResult,
  type ParsedParams,
  type PermissionMode,
  type PermissionRequest,
  type PermissionResponse,
  RpcError,
  visibleDawgText,
  visibleText,
} from "@dawg/protocol";
import { askedEvent, eventReason, seededEvents, watchedNow } from "./dawg-triggers.ts";
import { IDLE, WORKING } from "./generate.ts";
import { type Step, scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

// ---------------------------------------------------------------------------------------------
// Schedules: five cron fields in local time, read as the engine reads them
// ---------------------------------------------------------------------------------------------

const BOUNDS: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface MockCron {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  anyDay: boolean;
  anyWeekday: boolean;
}

function field(text: string, [min, max]: readonly [number, number]): number[] | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (match === null) return null;
    const range = match[1] as string;
    const step = match[2] === undefined ? 1 : Number(match[2]);
    let low = min;
    let high = max;
    if (range !== "*") {
      const [a, b] = range.split("-").map(Number) as [number, number | undefined];
      low = a;
      high = b ?? (match[2] === undefined ? a : max);
    }
    if (low < min || high > max || low > high || step < 1) return null;
    for (let value = low; value <= high; value += step) out.add(value);
  }
  return [...out].sort((a, b) => a - b);
}

/** Five fields, or null when they are not a schedule. */
export function parseMockCron(text: string): MockCron | null {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((part, index) => field(part, BOUNDS[index] as [number, number]));
  if (fields.some((one) => one === null)) return null;
  const [minutes, hours, days, months, weekdays] = fields as number[][];
  return {
    minutes: minutes as number[],
    hours: hours as number[],
    days: new Set(days),
    months: new Set(months),
    weekdays: new Set((weekdays as number[]).map((day) => day % 7)),
    anyDay: parts[2] === "*",
    anyWeekday: parts[4] === "*",
  };
}

/** The first time after `after` the schedule is due, in local time; null within five years. */
export function nextMockFire(cron: MockCron, after: number): number | null {
  const start = new Date(after);
  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (let count = 0; count < 5 * 366; count += 1) {
    const dayOk = cron.anyDay || cron.days.has(day.getDate());
    const weekdayOk = cron.anyWeekday || cron.weekdays.has(day.getDay());
    // As cron has it: with both a day of the month and of the week, either will do.
    const either = !cron.anyDay && !cron.anyWeekday ? dayOk || weekdayOk : dayOk && weekdayOk;
    if (cron.months.has(day.getMonth() + 1) && either) {
      for (const hour of cron.hours) {
        for (const minute of cron.minutes) {
          const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
          if (at.getTime() > after) return at.getTime();
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return null;
}

const two = (value: number) => String(value).padStart(2, "0");

/** The last time before `before` the schedule was due, within a week and a day; null if none. */
export function previousMockFire(text: string, before: number): number | null {
  const cron = parseMockCron(text);
  if (cron === null) return null;
  let last: number | null = null;
  let at = nextMockFire(cron, before - 8 * 24 * 60 * 60_000);
  while (at !== null && at < before) {
    last = at;
    at = nextMockFire(cron, at);
  }
  return last;
}

/** The schedule in words, as the engine says the common ones: "every Monday at 09:00". */
export function mockSchedule(text: string): string {
  const parts = text.trim().split(/\s+/);
  const [minute, hour, dom, month, dow] = parts;
  const simple = /^\d{1,2}$/;
  if (parts.length === 5 && simple.test(minute ?? "") && simple.test(hour ?? "")) {
    const at = `${two(Number(hour))}:${two(Number(minute))}`;
    if (dom === "*" && month === "*") {
      if (dow === "*") return `every day at ${at}`;
      if (dow === "1-5") return `weekdays at ${at}`;
      if (/^[0-7]$/.test(dow ?? "")) return `every ${DAY_NAMES[Number(dow) % 7]} at ${at}`;
    }
  }
  const hours = /^0 \*\/(\d{1,2}) \* \* \*$/.exec(text.trim());
  if (hours !== null) return `every ${hours[1]} hours`;
  return `on its own schedule, ${text.trim()}`;
}

/** "Monday 21 December at 09:00", as a reply says when a job first runs. */
function dayAt(time: number): string {
  const at = new Date(time);
  const date = at.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  return `${date.replace(",", "")} at ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** Why no job can be made while a dawg's jobs file cannot be read, in the engine's words. */
const UNREAD =
  "Dawg Code's file of this dawg's jobs (jobs.json) is not used: it does not hold what Dawg Code writes there. It may be a newer Dawg Code's, so it is left as it is. No job can be made until you mend the file or remove it.";

/** Milestone 18: why no more commands are kept running for a dawg, in the engine's words. */
const noRoom = (name: string) =>
  `${name} has 5 jobs that keep a command running, the most a dawg may have. Delete one in Jobs first.`;

const refused = (message: string, field?: "name" | "cron"): never => {
  throw new RpcError(
    ErrorCodes.InvalidParams,
    message,
    field === undefined ? undefined : { field },
  );
};

function nameProblem(name: string): string | null {
  const checked = checkDawgLine(name, DAWG_JOB_LIMITS.nameCharacters);
  if (checked.ok) return null;
  const { problem } = checked;
  if (problem.kind === "empty") return "Give the job a name.";
  if (problem.kind === "too-long") {
    return `The name has ${problem.characters} characters. The most is ${problem.max}.`;
  }
  return "The name holds a character that hides or reorders text. Take it out.";
}

// ---------------------------------------------------------------------------------------------
// The jobs
// ---------------------------------------------------------------------------------------------

/** What the jobs need of the rest of the mock engine. */
export interface MockJobsHost {
  now(): number;
  /** Throws as `dawg.get` does for a dawg that is not there. */
  check(dawgId: string): void;
  name(dawgId: string): string;
  /** Whether anything of the dawg's starts by itself: it is not paused, nor are all, nor on battery. */
  mayRun(dawgId: string): boolean;
  /** Tells the roster's watchers: `dawg.jobsChanged`. */
  told(dawgId: string): void;
  /** When the dawg's first job that is not paused is due, for its line on the roster. */
  nextAt(dawgId: string, at: number | undefined): void;
  /** Leaves a run of the job in the dawg's inbox, through the mock's runner. */
  queue(
    dawgId: string,
    prompt: string,
    job: NonNullable<DawgRunInfo["run"]["job"]>,
    cause?: "job" | "trigger",
  ): DawgRunInfo;
  /** A run as it is now, or null. */
  run(dawgId: string, runId: string): DawgRunInfo | null;
  /** Takes a run that waits out of the inbox, stopped before it started. */
  stop(dawgId: string, runId: string): void;
  play(session: MockSession, steps: Step[]): void;
  speed(): number;
}

type Kept = Omit<DawgJob, "lastRun"> & { lastRunId: string | null };

/** The job the mockup's Rex asks for, in its words. */
const ASKED = {
  name: "Weekly dependency check",
  cron: "0 9 * * 1",
  prompt:
    "Check Tally’s dependencies for new versions. Say which ones matter before the next release, and why. Write what you found in checks/, one file a week.",
};
/** A schedule that is no day and time, for the editor's five fields. */
const EVERY_TWO_HOURS = {
  name: "Inbox check",
  cron: "0 */2 * * *",
  prompt:
    "Read what came into the shared inbox folder since the last check, and list what needs me.",
};

const JOB_WORDS =
  /\b((every|each) (day|morning|evening|week|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|two hours|2 hours)|on a schedule|as a job|change the job)\b/i;

export class MockDawgJobs {
  readonly #host: MockJobsHost;
  readonly #jobs = new Map<string, Kept[]>();
  #made = 0;

  constructor(host: MockJobsHost) {
    this.#host = host;
  }

  // The protocol ---------------------------------------------------------------------------------

  list({ dawgId }: ParsedParams<"dawg.jobs">): MethodResult<"dawg.jobs"> {
    this.#host.check(dawgId);
    return { jobs: (this.#jobs.get(dawgId) ?? []).map((kept) => this.#shown(kept)), problem: null };
  }

  update({ dawgId, jobId, paused, cron }: ParsedParams<"dawg.job.update">): {
    job: DawgJob;
  } {
    const kept = this.#find(dawgId, jobId);
    if (cron !== undefined && kept.trigger !== undefined) {
      refused(
        `“${kept.name}” starts on an event, so it has no schedule to change. Ask in a chat to change what starts it.`,
        "cron",
      );
    }
    if (cron !== undefined) {
      const parsed = parseMockCron(cron);
      if (parsed === null) {
        refused(
          "This is not a schedule Dawg Code can read. Give five fields: minute, hour, day of the month, month and day of the week.",
          "cron",
        );
      }
      const next = nextMockFire(parsed as MockCron, this.#host.now());
      if (next === null) refused("This schedule never comes round. Choose another.", "cron");
      kept.cron = cron.trim().split(/\s+/).join(" ");
      kept.schedule = mockSchedule(kept.cron);
      kept.nextAt = next as number;
    }
    if (paused !== undefined && paused !== kept.paused) {
      kept.paused = paused;
      // Resumed, its next time is planned from now.
      if (!paused && kept.trigger === undefined) {
        kept.nextAt = this.#nextAt(kept.cron) ?? kept.nextAt;
      }
      // Milestone 18: paused it watches nothing; resumed it starts afresh.
      if (kept.trigger !== undefined) {
        kept.trigger = { ...kept.trigger, watching: !paused, why: null };
      }
    }
    this.#changed(dawgId);
    return { job: this.#shown(kept) };
  }

  remove({ dawgId, jobId }: ParsedParams<"dawg.job.remove">): MethodResult<"dawg.job.remove"> {
    this.#host.check(dawgId);
    const jobs = this.#jobs.get(dawgId) ?? [];
    const kept = jobs.find((one) => one.id === jobId);
    if (kept === undefined) return { removed: false };
    // A run of it still waiting goes too; one at work goes on.
    const waiting = this.#lastRun(kept);
    if (waiting?.status === "queued") this.#host.stop(dawgId, waiting.runId);
    this.#jobs.set(
      dawgId,
      jobs.filter((one) => one !== kept),
    );
    this.#changed(dawgId);
    return { removed: true };
  }

  run({ dawgId, jobId }: ParsedParams<"dawg.job.run">): MethodResult<"dawg.job.run"> {
    const kept = this.#find(dawgId, jobId);
    const last = this.#lastRun(kept);
    if (last?.status === "queued") return { run: last };
    const run = this.#host.queue(
      dawgId,
      kept.prompt,
      { id: kept.id, name: kept.name, schedule: kept.schedule },
      kept.trigger === undefined ? "job" : "trigger",
    );
    kept.lastRunId = run.runId;
    this.#changed(dawgId);
    return { run };
  }

  /** A dawg deleted: its jobs go with it. */
  forget(dawgId: string): void {
    this.#jobs.delete(dawgId);
  }

  // Asked for in a chat ----------------------------------------------------------------------------

  /** Whether a message in a dawg's chat asks for a job. */
  asks(session: MockSession, text: string): boolean {
    return (
      session.settings.dawg !== undefined && (JOB_WORDS.test(text) || askedEvent(text) !== null)
    );
  }

  /** The turn: a few words, then the card. */
  turn(session: MockSession, text: string): { turnId: string; steps: Step[] } {
    const dawgId = session.settings.dawg?.id ?? "";
    const by = { dawgId, name: this.#host.name(dawgId) };
    const replaced = /\bchange the job\b/i.test(text)
      ? (this.#jobs.get(dawgId)?.[0] ?? null)
      : null;
    // Milestone 18: an event in place of a schedule.
    const event = askedEvent(text);
    const given: { name: string; cron: string; prompt: string } =
      event !== null
        ? { name: event.name, cron: "", prompt: event.prompt }
        : /\b(two|2) hours\b/i.test(text)
          ? EVERY_TWO_HOURS
          : ASKED;
    // Asked for "hidden": a character that hides text in its name, which the card writes out.
    const name = /\bhidden\b/i.test(text)
      ? `${given.name.slice(0, 5)}\u200b${given.name.slice(5)}`
      : given.name;
    const shownName = visibleDawgText(name, { oneLine: true });
    const schedule = event?.schedule ?? mockSchedule(given.cron);
    const prompt =
      replaced === null ? given.prompt : `${given.prompt} Say also what changed since last week.`;
    const ask: DawgJobAsk = {
      by,
      name: shownName,
      cron: given.cron,
      schedule,
      recurring: true,
      firstAt: event !== null ? 0 : (this.#nextAt(given.cron) ?? this.#host.now()),
      prompt: visibleText(prompt),
      // As the engine: the chat's mode, or for a change the stricter of the job's and the chat's.
      mode:
        replaced === null
          ? session.settings.mode
          : stricterMode(replaced.mode, session.settings.mode),
      writtenOut: shownName === name ? [] : ["name"],
      replaces:
        replaced === null
          ? null
          : {
              jobId: replaced.id,
              name: replaced.name,
              schedule: replaced.schedule,
              prompt: replaced.prompt,
              mode: replaced.mode,
              ...(replaced.trigger === undefined ? {} : { trigger: replaced.trigger.event }),
            },
      ...(event === null ? {} : { trigger: event.event }),
      // Asked for with "unread": as when the dawg's jobs file cannot be read.
      // Milestone 18: with "no room", as when the dawg has as many watch commands as it may.
      problems: {
        ...(/\bunread\b/i.test(text) ? { jobs: UNREAD } : {}),
        ...(event !== null && /\bno room\b/i.test(text) ? { trigger: noRoom(by.name) } : {}),
      },
    };
    session.emit("session.status", { ...WORKING, message: "Working" });
    const turnId = session.ids.fresh("turn");
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: null,
    });
    const messageId = session.ids.fresh("message");
    const toolCallId = session.ids.fresh("call");
    const requestId = session.ids.fresh("request");
    const said =
      event !== null && replaced === null
        ? event.said
        : replaced === null
          ? "I can do that as a job. It runs with nobody watching, so here is exactly what I would run, and when."
          : "I can change it. Here is what it would run from now on.";
    const input =
      event === null
        ? { cron: given.cron, prompt, recurring: true, durable: true, name }
        : { ...event.input, prompt, name };
    const request: PermissionRequest = {
      requestId,
      toolCallId,
      toolName: "CronCreate",
      input,
      title:
        replaced === null
          ? `${by.name} wants to run this ${schedule}`
          : `${by.name} wants to change the job ${replaced.name}`,
      reason:
        event !== null
          ? eventReason(event.event, by.name)
          : `It runs as ${by.name}, in its own folder and under its own limits, with nobody watching, while Dawg Code is open. Its report comes to Activity. You can pause, change or delete it in Jobs.`,
      suggestions: [],
      onceOnly: true,
      dawgJob: ask,
    };
    return {
      turnId,
      steps: [
        {
          delay: scaledDelay(500, this.#host.speed()),
          run: () => {
            session.emit("message.started", { turnId, messageId });
            session.emit("message.delta", { turnId, messageId, text: said });
            session.emit("message.finished", {
              turnId,
              messageId,
              text: said,
              reasoning: null,
              toolCalls: [{ toolCallId, toolName: "CronCreate" }],
            });
            session.emit("tool.started", {
              turnId,
              messageId,
              toolCallId,
              toolName: "CronCreate",
              input,
            });
            session.emit("permission.requested", { turnId, request });
            session.emit("session.status", {
              status: "waiting",
              waitingOn: "permission",
              message: "Waiting for permission",
              queuePosition: null,
            });
          },
        },
      ],
    };
  }

  /**
   * The person's answer to a job's card, from their own client. False when the request is no
   * job's; throws as the engine does when the name it was given is refused, the card staying open.
   */
  answer(
    session: MockSession,
    params: { requestId: string; response: PermissionResponse },
  ): boolean {
    const pending = session.state.pending.get(params.requestId);
    if (pending?.kind !== "permission" || pending.request.dawgJob === undefined) return false;
    const ask = pending.request.dawgJob;
    const { response } = params;
    const { turnId, request } = pending;
    let made: Kept | null = null;
    if (response.behavior === "allow") {
      const answer =
        response.updatedInput === undefined
          ? { name: ask.name }
          : DawgJobAnswerSchema.safeParse(response.updatedInput).data;
      if (answer === undefined) return refused("The answer does not hold what Dawg Code needs.");
      const name = answer.name.trim();
      const problem = nameProblem(name);
      if (problem !== null) refused(problem, "name");
      if (ask.problems.jobs !== undefined) {
        throw new RpcError(ErrorCodes.InvalidState, ask.problems.jobs);
      }
      if (ask.problems.trigger !== undefined) {
        throw new RpcError(ErrorCodes.InvalidState, ask.problems.trigger);
      }
      made = this.#make(session, ask, name);
    }
    session.emit("request.resolved", {
      kind: "permission",
      turnId,
      requestId: params.requestId,
      outcome: "answered",
      response,
    });
    this.#host.play(session, this.#after(session, turnId, request.toolCallId, made));
    return true;
  }

  // The team "alone" -----------------------------------------------------------------------------

  /** The approved mockup's jobs: Rex's three, one of them paused, and Moose's one. */
  seed(
    ids: { rex: string; moose: string; biscuit: string },
    ended: (
      dawgId: string,
      prompt: string,
      job: NonNullable<DawgRunInfo["run"]["job"]>,
      at: number,
      report: Partial<DawgRunReport> & Pick<DawgRunReport, "outcome">,
      cause?: "job" | "trigger",
    ) => DawgRunInfo,
  ): void {
    const now = this.#host.now();
    const day = 24 * 60 * 60_000;
    const add = (
      dawgId: string,
      fields: {
        name: string;
        cron: string;
        prompt: string;
        paused?: boolean;
        madeDaysAgo: number;
        madeIn?: DawgJob["madeIn"];
      },
      last: {
        /** How long after its time it ran: 0 on time. */
        late: number;
        report: Partial<DawgRunReport> & Pick<DawgRunReport, "outcome">;
        missed?: number;
      } | null,
    ) => {
      const madeIn = fields.madeIn ?? null;
      const kept = this.#kept(dawgId, fields.name, fields.cron, fields.prompt, "default", madeIn);
      kept.paused = fields.paused === true;
      kept.createdAt = now - fields.madeDaysAgo * day;
      if (last !== null) {
        const job = { id: kept.id, name: kept.name, schedule: kept.schedule };
        // When it was last due, and ran.
        const due = previousMockFire(fields.cron, now) ?? now - day;
        const at = Math.min(due + last.late, now - 60_000);
        const run = ended(dawgId, fields.prompt, job, at, last.report);
        kept.lastRunId = run.runId;
        if (last.missed !== undefined) kept.caughtUp = { missed: last.missed, at };
      }
    };
    add(
      ids.rex,
      {
        name: "Weekly dependency check",
        cron: "0 9 * * 1",
        prompt:
          "Check Tally’s dependencies for new versions. Say which ones matter before the next release, and why. Have Moose try the one that matters most on a branch of its copy. Write what you found in checks/, one file a week.",
        madeDaysAgo: 17,
        madeIn: { sessionId: "s-weekly-checks", title: "Weekly checks" },
      },
      {
        late: 0,
        report: {
          outcome: "finished",
          answer: "Nothing new that Tally uses. Next week again.",
          files: { changed: ["checks/dependencies.md"], more: 0 },
          tokens: 370_000,
        },
      },
    );
    add(
      ids.rex,
      {
        name: "Morning summary",
        cron: "0 8 * * *",
        prompt:
          "Read what changed in Tally since yesterday, in the log and in CHANGES.md. Write me three lines: what moved, what is stuck, and what needs me.",
        madeDaysAgo: 12,
      },
      {
        late: 41 * 60_000,
        report: {
          outcome: "finished",
          answer: "Moved: the notes for 0.9 are written. Stuck: nothing. Needs you: nothing today.",
          tokens: 58_000,
        },
        missed: 3,
      },
    );
    add(
      ids.rex,
      {
        name: "Release notes, first draft",
        cron: "0 16 * * 4",
        prompt:
          "Gather this week’s changes from Scout, and have Biscuit draft the release notes from them. Leave the draft in notes/, and tell me what is missing.",
        paused: true,
        madeDaysAgo: 11,
      },
      {
        late: 0,
        report: { outcome: "finished", answer: "The draft is in notes/.", tokens: 120_000 },
      },
    );
    add(
      ids.moose,
      {
        name: "Docs site links",
        cron: "30 7 * * *",
        prompt:
          "Run check-links.py on a copy of the docs folder. Say which links go nowhere, and change nothing.",
        madeDaysAgo: 2,
      },
      null,
    );
    // Milestone 18: Biscuit's start on events, one of each kind.
    for (const one of seededEvents(now)) {
      const kept = this.#kept(ids.biscuit, one.name, "", one.prompt, "default", null, {
        schedule: one.schedule,
        trigger: one.trigger,
      });
      kept.createdAt = now - one.madeDaysAgo * day;
      if (one.answer === null || one.trigger.lastFiredAt === null) continue;
      const run = ended(
        ids.biscuit,
        one.prompt,
        { id: kept.id, name: kept.name, schedule: kept.schedule },
        one.trigger.lastFiredAt,
        { outcome: "finished", answer: one.answer, tokens: 41_000 },
        "trigger",
      );
      kept.lastRunId = run.runId;
    }
    for (const dawgId of [ids.rex, ids.moose]) this.#host.nextAt(dawgId, this.#firstDue(dawgId));
  }

  // ---------------------------------------------------------------------------------------------

  #nextAt(cron: string): number | null {
    const parsed = parseMockCron(cron);
    return parsed === null ? null : nextMockFire(parsed, this.#host.now());
  }

  #kept(
    dawgId: string,
    name: string,
    cron: string,
    prompt: string,
    mode: PermissionMode,
    madeIn: DawgJob["madeIn"],
    /** Milestone 18: what starts it, in place of `cron`. */
    event?: Pick<DawgJob, "schedule" | "trigger">,
  ): Kept {
    this.#made += 1;
    const now = this.#host.now();
    const kept: Kept = {
      id: (0x0a1b0000 + this.#made).toString(16).padStart(8, "0"),
      dawgId,
      name,
      cron,
      schedule: event?.schedule ?? mockSchedule(cron),
      recurring: true,
      prompt,
      paused: false,
      nextAt: event !== undefined ? 0 : (this.#nextAt(cron) ?? now),
      mode,
      createdAt: now,
      madeIn,
      caughtUp: null,
      lastRunId: null,
      ...(event?.trigger === undefined ? {} : { trigger: event.trigger }),
    };
    this.#jobs.set(dawgId, [...(this.#jobs.get(dawgId) ?? []), kept]);
    return kept;
  }

  /** What a yes makes: a new job, or the one it replaces changed, keeping its id. */
  #make(session: MockSession, ask: DawgJobAsk, name: string): Kept {
    const dawgId = ask.by.dawgId;
    this.#host.check(dawgId);
    const madeIn = { sessionId: session.id, title: session.settings.title };
    const replaced =
      ask.replaces === null
        ? undefined
        : this.#jobs.get(dawgId)?.find((one) => one.id === ask.replaces?.jobId);
    let kept: Kept;
    if (replaced !== undefined) {
      Object.assign(replaced, {
        name,
        cron: ask.cron,
        schedule: ask.schedule,
        prompt: ask.prompt,
        mode: stricterMode(ask.mode, session.settings.mode),
        nextAt: this.#nextAt(ask.cron) ?? replaced.nextAt,
        ...(ask.trigger === undefined ? {} : { trigger: watchedNow(ask.trigger) }),
      });
      kept = replaced;
    } else {
      if ((this.#jobs.get(dawgId)?.length ?? 0) >= DAWG_JOB_LIMITS.jobs) {
        throw new RpcError(
          ErrorCodes.InvalidState,
          `${this.#host.name(dawgId)} has ${DAWG_JOB_LIMITS.jobs} jobs, the most a dawg has. Delete one first.`,
        );
      }
      const mode = stricterMode(ask.mode, session.settings.mode);
      const event =
        ask.trigger === undefined
          ? undefined
          : { schedule: ask.schedule, trigger: watchedNow(ask.trigger) };
      kept = this.#kept(dawgId, name, ask.cron, ask.prompt, mode, madeIn, event);
    }
    this.#changed(dawgId);
    return kept;
  }

  /** The rest of the turn after the answer: the call's result, then a line from the dawg. */
  #after(session: MockSession, turnId: string, toolCallId: string, made: Kept | null): Step[] {
    const text =
      made === null
        ? "Then I will do it when you ask me in a chat."
        : made.trigger !== undefined
          ? `It is in my Jobs. It runs ${made.schedule}, and its report comes to Activity.`
          : `It is in my Jobs. The first one runs on ${dayAt(made.nextAt)}, and its report comes to Activity.`;
    const messageId = session.ids.fresh("message");
    const speed = this.#host.speed();
    return [
      {
        delay: scaledDelay(200, speed),
        run: () => {
          session.emit("session.status", { ...WORKING, message: "Working" });
          session.emit("tool.finished", {
            turnId,
            toolCallId,
            toolName: "CronCreate",
            outcome: made === null ? "denied" : "success",
            content: [
              {
                type: "text",
                text:
                  made === null
                    ? "The person said no. Nothing was made."
                    : `Made the job ${made.name}: ${made.schedule}.`,
              },
            ],
            display: null,
            durationMs: 20,
          });
        },
      },
      {
        delay: scaledDelay(400, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text });
          session.emit("message.finished", {
            turnId,
            messageId,
            text,
            reasoning: null,
            toolCalls: [],
          });
        },
      },
      {
        delay: scaledDelay(60, speed),
        run: () => {
          const now = session.now();
          session.emit("turn.finished", {
            turnId,
            stopReason: "completed",
            finalText: text,
            error: null,
            durationMs: Math.max(0, now - (session.state.turn?.startedAt ?? now)),
          });
          session.emit("session.status", IDLE);
        },
      },
    ];
  }

  #find(dawgId: string, jobId: string): Kept {
    this.#host.check(dawgId);
    const kept = this.#jobs.get(dawgId)?.find((one) => one.id === jobId);
    if (kept === undefined) {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        `${this.#host.name(dawgId)} has no job with the id ${jobId}.`,
      );
    }
    return kept;
  }

  #lastRun(kept: Kept): DawgRunInfo | null {
    return kept.lastRunId === null ? null : this.#host.run(kept.dawgId, kept.lastRunId);
  }

  #shown(kept: Kept): DawgJob {
    const { lastRunId: _id, ...job } = kept;
    const { trigger } = job;
    // Milestone 18: paused in any way, or on battery, it watches nothing, and a client says why.
    const off = job.paused || !this.#host.mayRun(job.dawgId);
    return {
      ...job,
      lastRun: this.#lastRun(kept),
      ...(trigger === undefined || !off
        ? {}
        : { trigger: { ...trigger, watching: false, why: null } }),
    };
  }

  /** Milestone 18: "Pause all" or the battery changed: what starts on an event is watched or not. */
  holdChanged(): void {
    for (const [dawgId, jobs] of this.#jobs) {
      if (jobs.some((one) => one.trigger !== undefined)) this.#host.told(dawgId);
    }
  }

  #firstDue(dawgId: string): number | undefined {
    const due = (this.#jobs.get(dawgId) ?? [])
      .filter((one) => !one.paused && one.trigger === undefined)
      .map((one) => one.nextAt)
      .sort((a, b) => a - b);
    return due[0];
  }

  #changed(dawgId: string): void {
    this.#host.nextAt(dawgId, this.#firstDue(dawgId));
    this.#host.told(dawgId);
  }
}

/** The stricter of two modes, as the engine's `stricterMode`: the one the other allows. */
const RUNS_IN: Readonly<Record<PermissionMode, readonly PermissionMode[]>> = {
  plan: ["plan"],
  dontAsk: ["plan", "dontAsk"],
  default: ["plan", "dontAsk", "default"],
  acceptEdits: ["plan", "dontAsk", "default", "acceptEdits"],
  auto: ["plan", "dontAsk", "default", "auto"],
  bypassPermissions: ["plan", "dontAsk", "default", "acceptEdits", "auto", "bypassPermissions"],
};
function stricterMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  if (RUNS_IN[a].includes(b)) return b;
  if (RUNS_IN[b].includes(a)) return a;
  return "default";
}
