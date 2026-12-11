/**
 * Round 6: scheduled prompts, `/loop` and the Monitor tool in the mock engine, as the real engine
 * shows them (engine/src/schedule, engine/src/tools/monitor):
 *
 * - `/loop 5m check the deploy` runs the prompt now as the /loop turn, lists a fixed loop
 *   (`schedules.updated`) and, once the session is idle, runs it again as a turn whose
 *   `turn.started` carries `origin: { kind: "schedule" }`. So a demo need not wait five minutes,
 *   the mock's first run comes a few seconds after the /loop turn (at once when playback is
 *   instant); the next is listed at the real interval. `/loop` without an interval is a
 *   self-paced loop: the model's next run is listed with its reason and never comes by itself.
 * - `schedules.cancel` takes one off the list; `/tasks` lists them.
 * - A prompt that asks to watch the build starts a Monitor call: a background command whose lines
 *   arrive, while the session is idle, as a turn with `origin: { kind: "monitor" }`.
 * - Round 8: a prompt that asks for a durable task (one kept across restarts) makes a CronCreate
 *   call with `durable: true`, and the task is listed with `durable: true`. It never fires by
 *   itself in the mock; the real engine keeps it in dawg's data folder (engine/src/schedule/durable.ts).
 *
 * Nothing runs: no command, no timer outside the engine's clock.
 */
import type {
  BackgroundTask,
  CommandDisplay,
  ScheduledTask,
  SchedulesState,
  TurnOrigin,
} from "@dawg/protocol";
import { ErrorCodes, RpcError } from "@dawg/protocol";
import type { MockClock } from "./api.ts";
import { IDLE, WORKING } from "./generate.ts";
import { type Step, scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

/** How long after the /loop turn the mock's first scheduled run comes, at speed 1. */
export const MOCK_FIRST_RUN_MS = 4_000;
/** How long after a Monitor call its lines arrive, at speed 1. */
export const MOCK_MONITOR_LINES_MS = 2_500;
/** A demo delay at a playback speed: not capped like a recorded gap (player.ts). */
function demoDelay(ms: number, speed: number): number {
  return Number.isFinite(speed) ? ms / speed : 0;
}

/** The real engine's limits, shown as it shows them. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MONITOR_DEADLINE_MS = 5 * 60 * 1000;

const ONLY_WHILE_OPEN =
  "Loops and scheduled prompts run only while dawg is open and the session is idle.";

const WATCH_WORDS = /\bwatch\b.*\b(build|log|logs)\b/i;

/** Whether a prompt asks for the scripted Monitor call. */
export function asksForMonitor(text: string): boolean {
  return WATCH_WORDS.test(text);
}

const DURABLE_WORDS = /\b(durable|across restarts|after (a |dawg )?restarts?)\b/i;

/** Round 8: whether a prompt asks for the scripted durable CronCreate call. */
export function asksForDurable(text: string): boolean {
  return DURABLE_WORDS.test(text);
}

/** The demo's durable task: weekdays at 09:03, as the real engine lists it. */
const DURABLE_CRON = "3 9 * * 1-5";
const DURABLE_SCHEDULE = "at 09:03 on weekdays";
const DURABLE_PROMPT = "Summarise yesterday's commits on main in five lines.";

/** The next weekday 09:03 after `now`, in local time. */
function nextWeekdayAt903(now: number): number {
  const at = new Date(now);
  at.setHours(9, 3, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  while (at.getDay() === 0 || at.getDay() === 6) at.setDate(at.getDate() + 1);
  return at.getTime();
}

const UNITS: Record<string, number> = { s: 1 / 60, m: 1, h: 60, d: 1440 };

/** `/loop` arguments: a leading interval ("5m", "2h") and the prompt. */
export function parseLoop(args: string): { minutes: number | null; prompt: string } {
  const match = /^(\d+)\s*([smhd])\b\s*(.*)$/is.exec(args.trim());
  if (match === null) return { minutes: null, prompt: args.trim() };
  const minutes = Math.max(
    1,
    Math.ceil(Number(match[1]) * (UNITS[(match[2] as string).toLowerCase()] ?? 1)),
  );
  return { minutes, prompt: (match[3] as string).trim() };
}

function everyText(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? "every day" : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "every hour" : `every ${minutes / 60} hours`;
  return minutes === 1 ? "every minute" : `every ${minutes} minutes`;
}

function cronFor(minutes: number): string {
  if (minutes < 60) return minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`;
  if (minutes < 1440) return `0 */${minutes / 60} * * *`;
  return "0 9 * * *";
}

export interface ScheduleHost {
  clock: MockClock;
  speed(): number;
  /** Plays steps in the session, as its turn. */
  play(session: MockSession, steps: Step[]): void;
  /** Whether the session still exists. */
  alive(session: MockSession): boolean;
}

export class MockSchedules {
  readonly #host: ScheduleHost;
  /** A pending timer per session, for its next scheduled run or monitor turn. */
  readonly #timers = new Map<string, unknown>();
  /** A monitor's lines still to deliver, per session. */
  readonly #monitorLines = new Map<string, { task: BackgroundTask; lines: string[] }>();
  /** Review (round 8): sessions whose composer has a draft (`schedules.hold`). */
  readonly #held = new Set<string>();
  #counter = 0;

  constructor(host: ScheduleHost) {
    this.#host = host;
  }

  #state(session: MockSession): SchedulesState {
    return session.state.schedules ?? { tasks: [], active: true, inactiveReason: null };
  }

  #publish(session: MockSession, tasks: ScheduledTask[]): void {
    session.emit("schedules.updated", { tasks, active: true, inactiveReason: null });
  }

  #newId(): string {
    this.#counter += 1;
    return (0x5c0e0000 + this.#counter * 0x1f3d).toString(16).padStart(8, "0").slice(-8);
  }

  /** `/loop`: lists the loop, then its first run as the /loop turn. */
  loop(session: MockSession, args: string): { output: string; turnId: string } {
    if (session.busy) {
      throw new RpcError(ErrorCodes.SessionBusy, "/loop has to wait until the current turn ends.");
    }
    const { minutes, prompt: typed } = parseLoop(args);
    const prompt = typed === "" ? "Carry on with the work in progress and report briefly." : typed;
    const now = this.#host.clock.now();
    const id = this.#newId();
    const tasks = this.#state(session).tasks.filter(
      (t) => minutes !== null || t.loop !== "self-paced",
    );
    const task: ScheduledTask =
      minutes === null
        ? {
            id,
            cron: null,
            humanSchedule: "in 10 minutes (self-paced)",
            prompt,
            recurring: false,
            loop: "self-paced",
            createdAt: now,
            nextFireAt: now + 10 * 60_000,
            lastFiredAt: now,
            fireCount: 1,
            expiresAt: now + MAX_AGE_MS,
            reason: "the model checks again once the build has had time to finish",
          }
        : {
            id,
            cron: cronFor(minutes),
            humanSchedule: everyText(minutes),
            prompt,
            recurring: true,
            loop: "fixed",
            createdAt: now,
            nextFireAt: now + minutes * 60_000,
            lastFiredAt: null,
            fireCount: 0,
            expiresAt: now + MAX_AGE_MS,
            reason: null,
          };
    this.#publish(session, [...tasks, task]);
    const turnId = this.#turn(session, prompt, { command: { name: "loop", args: args.trim() } }, [
      minutes === null
        ? "(mock engine) The first iteration of the self-paced loop: nothing ran. The next is listed in the Tasks pane."
        : `(mock engine) The first run of the loop: nothing ran. It runs again ${task.humanSchedule}; in the mock, the next run comes in a few seconds.`,
    ]);
    const text =
      minutes === null
        ? `Self-paced loop ${id} started: after each iteration the model picks when the next one runs.\n\n${ONLY_WHILE_OPEN}`
        : `Loop ${id} runs ${task.humanSchedule}; the first run is now.\n\n${ONLY_WHILE_OPEN}\n\nCancel it from the Tasks pane or with /tasks cancel ${id}.`;
    if (minutes !== null) this.#armFirstRun(session, id);
    return { output: text, turnId };
  }

  /** `/tasks`: the list, or `/tasks cancel <id>`. */
  tasks(session: MockSession, args: string): string {
    const [verb, id] = args.trim().split(/\s+/);
    if (verb === "cancel" && id !== undefined) {
      if (!this.cancel(session, id)) {
        throw new RpcError(ErrorCodes.InvalidParams, `Nothing in this session has the id ${id}.`);
      }
      return `Cancelled \`${id}\`.`;
    }
    const lines = ["**Scheduled prompts and loops**"];
    const tasks = this.#state(session).tasks;
    if (tasks.length === 0) lines.push("None.");
    for (const t of tasks) {
      const kept = t.durable === true ? " (durable: kept for this folder)" : "";
      lines.push(`- \`${t.id}\` ${t.humanSchedule}${kept}: ${t.prompt}`);
    }
    lines.push(ONLY_WHILE_OPEN);
    return lines.join("\n");
  }

  /** `schedules.cancel`. */
  cancel(session: MockSession, id: string): boolean {
    const tasks = this.#state(session).tasks;
    if (!tasks.some((t) => t.id === id)) return false;
    this.#publish(
      session,
      tasks.filter((t) => t.id !== id),
    );
    return true;
  }

  /**
   * `schedules.hold` (review, round 8): while held, nothing starts a turn by itself; what came
   * due runs once released.
   */
  hold(session: MockSession, held: boolean): boolean {
    if (held) this.#held.add(session.id);
    else if (this.#held.delete(session.id)) this.#armNext(session);
    return held;
  }

  /** A turn ended: something due may run once the session has been idle a moment. */
  turnEnded(session: MockSession): void {
    this.#armNext(session);
  }

  /** The session closed or went away. */
  forget(sessionId: string): void {
    const timer = this.#timers.get(sessionId);
    if (timer !== undefined) this.#host.clock.clearTimeout(timer);
    this.#timers.delete(sessionId);
    this.#monitorLines.delete(sessionId);
    this.#held.delete(sessionId);
  }

  // --- Monitor ------------------------------------------------------------------------------

  /** A prompt that asks to watch the build: the model starts a monitor. */
  monitorTurn(session: MockSession, text: string): { turnId: string; steps: Step[] } {
    session.emit("session.status", { ...WORKING, message: "Working" });
    const turnId = session.ids.fresh("turn");
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: null,
    });
    const speed = this.#host.speed();
    const messageId = session.ids.fresh("message");
    const toolCallId = session.ids.fresh("call");
    const taskId = session.ids.fresh("bash-monitor");
    const command = "tail -F build.log | grep --line-buffered -E 'error|warning'";
    const intro = "I'll watch the build log and look at whatever it prints.";
    const steps: Step[] = [
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text: intro });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: intro,
            reasoning: null,
            toolCalls: [{ toolCallId, toolName: "Monitor" }],
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId,
            toolName: "Monitor",
            input: { description: "build log", command },
          });
        },
      },
      {
        delay: scaledDelay(300, speed),
        run: () => {
          const now = this.#host.clock.now();
          const task: BackgroundTask = {
            taskId,
            command,
            description: "build log",
            cwd: session.settings.cwd,
            status: "running",
            exitCode: null,
            signal: null,
            stopReason: null,
            startedAt: now,
            endedAt: null,
            outputBytes: 0,
            monitor: { deadlineAt: now + MONITOR_DEADLINE_MS },
          };
          session.emit("background.updated", { task });
          const display: CommandDisplay = {
            kind: "command",
            command,
            cwd: session.settings.cwd,
            exitCode: null,
            durationMs: null,
            timedOut: false,
            interrupted: false,
            backgroundTaskId: taskId,
            outputPath: null,
            output: null,
            notes: [],
          };
          session.emit("tool.finished", {
            turnId,
            toolCallId,
            toolName: "Monitor",
            outcome: "success",
            content: [
              {
                type: "text",
                text: `(mock engine) Monitor started as task ${taskId}: build log. Nothing runs; its lines are made up.`,
              },
            ],
            display,
            durationMs: 300,
          });
          const lines = [
            "src/report.ts:41:7 - error TS2322: Type 'string' is not assignable to type 'number'.",
            "Found 1 error. Watching for file changes.",
          ];
          this.#monitorLines.set(session.id, { task, lines });
        },
      },
      ...replySteps(session, speed, turnId, "Watching the build log. I'll look at what it prints."),
    ];
    return { turnId, steps };
  }

  // --- Durable tasks (round 8) ----------------------------------------------------------------

  /** A prompt that asks for a task kept across restarts: CronCreate with `durable: true`. */
  durableTurn(session: MockSession, text: string): { turnId: string; steps: Step[] } {
    session.emit("session.status", { ...WORKING, message: "Working" });
    const turnId = session.ids.fresh("turn");
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: null,
    });
    const speed = this.#host.speed();
    const messageId = session.ids.fresh("message");
    const toolCallId = session.ids.fresh("call");
    const intro = "I'll schedule that as a durable task, so it is kept across restarts of dawg.";
    const input = { cron: DURABLE_CRON, prompt: DURABLE_PROMPT, recurring: true, durable: true };
    const steps: Step[] = [
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.delta", { turnId, messageId, text: intro });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: intro,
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
        },
      },
      {
        delay: scaledDelay(300, speed),
        run: () => {
          const now = this.#host.clock.now();
          const task: ScheduledTask = {
            id: this.#newId(),
            cron: DURABLE_CRON,
            humanSchedule: DURABLE_SCHEDULE,
            prompt: DURABLE_PROMPT,
            recurring: true,
            loop: null,
            createdAt: now,
            nextFireAt: nextWeekdayAt903(now),
            lastFiredAt: null,
            fireCount: 0,
            expiresAt: now + MAX_AGE_MS,
            reason: null,
            durable: true,
            // Review (round 8): the real engine keeps the mode it was made in.
            madeInMode: "default",
          };
          this.#publish(session, [...this.#state(session).tasks, task]);
          session.emit("tool.finished", {
            turnId,
            toolCallId,
            toolName: "CronCreate",
            outcome: "success",
            content: [
              {
                type: "text",
                text: [
                  `Scheduled durable task ${task.id}: ${DURABLE_SCHEDULE}.`,
                  "durable: true. (mock engine) Nothing is kept: the real engine keeps it for this folder in dawg's own data folder, outside the repository, across restarts.",
                  "It runs only while dawg is running with a session of this folder open and idle.",
                ].join("\n"),
              },
            ],
            display: null,
            durationMs: 300,
          });
        },
      },
      ...replySteps(
        session,
        speed,
        turnId,
        `Scheduled: ${DURABLE_SCHEDULE}. It is kept across restarts and runs while dawg is open with a session of this folder.`,
      ),
    ];
    return { turnId, steps };
  }

  // --- Firing -------------------------------------------------------------------------------

  #armFirstRun(session: MockSession, id: string): void {
    const at = this.#host.clock.now() + demoDelay(MOCK_FIRST_RUN_MS, this.#host.speed());
    // Listed as the mock runs it.
    this.#publish(
      session,
      this.#state(session).tasks.map((t) => (t.id === id ? { ...t, nextFireAt: at } : t)),
    );
    this.#armNext(session);
  }

  /**
   * Sets the timer for what comes next: a monitor's lines, or a loop's first run (the mock's
   * demo). Later runs are only listed, so a test's clock can run every timer to the end.
   */
  #armNext(session: MockSession): void {
    const speed = this.#host.speed();
    const now = this.#host.clock.now();
    const delays: number[] = [];
    if (this.#monitorLines.has(session.id)) delays.push(demoDelay(MOCK_MONITOR_LINES_MS, speed));
    for (const t of this.#state(session).tasks) {
      if (t.loop === "fixed" && t.fireCount === 0) delays.push(Math.max(0, t.nextFireAt - now));
    }
    if (delays.length > 0) this.#arm(session, Math.min(...delays));
  }

  #arm(session: MockSession, delay: number): void {
    const old = this.#timers.get(session.id);
    if (old !== undefined) this.#host.clock.clearTimeout(old);
    this.#timers.set(
      session.id,
      this.#host.clock.setTimeout(() => {
        this.#timers.delete(session.id);
        this.#due(session);
      }, delay),
    );
  }

  /** Runs what is due, when the session is idle; a turn that is running re-arms it as it ends. */
  #due(session: MockSession): void {
    if (!this.#host.alive(session) || session.busy || this.#held.has(session.id)) return;
    const monitor = this.#monitorLines.get(session.id);
    if (monitor !== undefined) {
      this.#monitorLines.delete(session.id);
      this.#deliverMonitor(session, monitor.task, monitor.lines);
      return;
    }
    const now = this.#host.clock.now();
    const due = this.#state(session).tasks.find((t) => t.loop === "fixed" && t.nextFireAt <= now);
    if (due === undefined) return;
    // A daily loop ("0 9 * * *") is the only kind stepMinutes does not read.
    const interval = (due.cron === null ? null : stepMinutes(due.cron)) ?? 1440;
    this.#publish(
      session,
      this.#state(session).tasks.map((t) =>
        t.id === due.id
          ? {
              ...t,
              lastFiredAt: now,
              fireCount: t.fireCount + 1,
              nextFireAt: now + interval * 60_000,
            }
          : t,
      ),
    );
    this.#turn(
      session,
      due.prompt,
      {
        origin: {
          kind: "schedule",
          scheduleId: due.id,
          humanSchedule: due.humanSchedule,
          loop: due.loop,
        },
      },
      [
        `(mock engine) A scheduled run of loop ${due.id}: nothing ran. It runs again ${due.humanSchedule} while dawg is open.`,
      ],
    );
  }

  #deliverMonitor(session: MockSession, task: BackgroundTask, lines: string[]): void {
    const output = `${lines.join("\n")}\n`;
    // Read with background.output; a snapshot counts it (background.ts, withOutput).
    session.backgroundOutput.set(
      task.taskId,
      (session.backgroundOutput.get(task.taskId) ?? "") + output,
    );
    // As the engine gives them to the model: dawg's line, then the lines fenced (review).
    const text = [
      `Monitor ${task.taskId} ("${task.description}") printed ${lines.length} lines, quoted here as printed:`,
      "```text",
      ...lines,
      "```",
    ].join("\n");
    this.#turn(
      session,
      text,
      {
        origin: {
          kind: "monitor",
          taskId: task.taskId,
          description: task.description ?? task.command,
          lines: lines.length,
        },
      },
      [
        "(mock engine) The build log shows a type error at `src/report.ts` line 41: a string is passed where a number is expected.",
      ],
    );
  }

  /** A turn: working and `turn.started` at once, then a short reply. */
  #turn(
    session: MockSession,
    text: string,
    how: { command?: { name: string; args: string }; origin?: TurnOrigin },
    reply: string[],
  ): string {
    session.emit("session.status", { ...WORKING, message: "Working" });
    const turnId = session.ids.fresh("turn");
    session.emit("turn.started", {
      turnId,
      prompt: { content: [{ type: "text", text }], mentions: [] },
      command: how.command ?? null,
      ...(how.origin === undefined ? {} : { origin: how.origin }),
    });
    this.#host.play(session, replySteps(session, this.#host.speed(), turnId, reply.join("\n\n")));
    return turnId;
  }
}

/** "*\/5 * * * *" → 5; null for anything else. */
function stepMinutes(cron: string): number | null {
  const match = /^\*\/(\d+) \* \* \* \*$/.exec(cron);
  if (match !== null) return Number(match[1]);
  if (cron === "* * * * *") return 1;
  const hours = /^0 \*\/(\d+) \* \* \*$/.exec(cron);
  return hours === null ? null : Number(hours[1]) * 60;
}

/** A reply streamed at once, then the turn's end. */
function replySteps(session: MockSession, speed: number, turnId: string, text: string): Step[] {
  const messageId = session.ids.fresh("message");
  return [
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
