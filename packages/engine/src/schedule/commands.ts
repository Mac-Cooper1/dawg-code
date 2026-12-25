/**
 * `/loop` and `/tasks`.
 *
 * `/loop [interval] [prompt]` (scheduled-tasks page, "Run a prompt repeatedly with /loop"):
 * - with an interval, a recurring task on the nearest clean cron step (fixed loop);
 * - without one, a self-paced loop: after each iteration the model picks the next delay with
 *   ScheduleWakeup, or ends the loop;
 * - without a prompt, the default loop prompt (loop.md, or dawg's maintenance prompt).
 * The `/loop` turn itself is the first iteration (not documented; decided here, so the person
 * sees the prompt work at once). Unlike Claude Code, where `/loop` is a skill the model carries
 * out, dawg schedules the loop itself, so it never depends on a model calling a tool correctly.
 *
 * `/tasks` lists what runs in the session besides its turns: scheduled prompts and loops, and
 * background commands and monitors; `/tasks cancel <id>` cancels or stops one. Round 7: and
 * workflow runs (../workflows), stopped with their agents the same way. Round 8: and the folder's
 * durable tasks (./durable.ts).
 */
import { CommandError, type CommandResult, type SlashCommand } from "../commands/types.ts";
import { leavesOut } from "../prompt/sets.ts";
import { RuntimeError } from "../runtime/errors.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { durableRunNote } from "./durable.ts";
import { minutesText, parseLoopArguments } from "./interval.ts";
import { readLoopPrompt } from "./loop-prompt.ts";
import type { ScheduleRunner } from "./runner.ts";

function runnerOf(session: SessionRuntime, command: string): ScheduleRunner {
  const runner = session.schedules;
  if (runner === null) {
    throw new CommandError(command, "Scheduled prompts and loops work only in a main session.");
  }
  return runner;
}

/** The tool a self-paced loop needs. */
const SCHEDULE_WAKEUP = "ScheduleWakeup";

const ONLY_WHILE_OPEN =
  "Loops and scheduled prompts run only while dawg is open and the session is idle.";
const DURABLE_WHILE_OPEN =
  "Durable tasks are kept for this folder across sessions and restarts, and run while dawg has a session of this folder open and idle.";

export const loopCommand: SlashCommand = {
  name: "loop",
  description:
    "Run a prompt again and again while dawg is open: every interval (/loop 5m check the deploy), or at a pace the model picks",
  argumentHint: "[interval] [prompt]",
  async run(ctx): Promise<CommandResult> {
    const runner = runnerOf(ctx.session, ctx.name);
    if (ctx.session.busy) {
      throw new RuntimeError("SessionBusy", "/loop has to wait until the current turn ends.");
    }
    const reason = runner.inactiveReason();
    if (reason !== null) throw new CommandError(ctx.name, reason);
    const args = parseLoopArguments(ctx.args);
    if (args.interval === null && leavesOut(ctx.session.promptSet, SCHEDULE_WAKEUP)) {
      // The model sets the pace with that tool, so the loop would end after its first run.
      throw new CommandError(
        ctx.name,
        "This session's model cannot pick the pace of a loop: it started without the scheduling tools. Give an interval, such as /loop 10m check the deploy.",
      );
    }
    const loopFile =
      args.prompt === null ? await readLoopPrompt(ctx.session.cwd, ctx.homeDir) : null;
    const promptText = args.prompt ?? (loopFile?.text as string);
    const source =
      loopFile === null
        ? ""
        : loopFile.path === null
          ? " It runs dawg's built-in maintenance prompt."
          : ` It runs the prompt in ${loopFile.path}${loopFile.truncated ? " (cut at 25,000 bytes)" : ""}, read again at each run.`;
    let text: string;
    try {
      if (args.interval !== null) {
        const { task, rounded } = runner.startFixedLoop(args.interval.minutes, args.prompt);
        runner.noteForNextTurn(
          `The person started /loop ${task.id}: the prompt that follows runs now, then again ${task.humanSchedule} while this session is open and idle, until they cancel it or it expires after 30 days. Do the work and report briefly. It repeats by itself: do not schedule it again.`,
        );
        text = [
          `Loop ${task.id} runs ${task.humanSchedule}; the first run is now, the next at ${runner.timeText(task.nextFireAt)}.`,
          ...(rounded === null ? [] : [rounded]),
          source.trim(),
          ONLY_WHILE_OPEN,
          `Cancel it from the Tasks pane, with /tasks cancel ${task.id}, or by asking. It ends by itself after 30 days.`,
        ]
          .filter((line) => line !== "")
          .join("\n\n");
      } else {
        const { id, replaced } = runner.startSelfPacedLoop(args.prompt);
        runner.noteForNextTurn(
          `The person started the self-paced /loop ${id}: the prompt that follows is its first iteration. When you have finished, choose when the next iteration runs by calling ScheduleWakeup with delaySeconds (60 to 3600) and a short reason: wait less while something is changing, more when nothing is pending. If the work is complete, call ScheduleWakeup with stop: true instead. If you call neither, the loop ends.`,
        );
        text = [
          `Self-paced loop ${id} started: after each iteration the model picks when the next one runs, between ${minutesText(1)} and ${minutesText(60)} away.`,
          ...(replaced === null ? [] : [`It replaces the self-paced loop ${replaced}.`]),
          source.trim(),
          ONLY_WHILE_OPEN,
          `Stop it while it waits with Esc on an empty prompt (or Ctrl+C in dawg's terminal), from the Tasks pane, or with /tasks cancel ${id}.`,
        ]
          .filter((line) => line !== "")
          .join("\n\n");
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "ScheduleError" || error.name === "CronError")
      ) {
        throw new CommandError(ctx.name, error.message);
      }
      throw error;
    }
    return {
      kind: "prompt",
      prompt: { content: [{ type: "text", text: promptText }] },
      text,
      // Phase 6, milestone 6 (last check): a bare /loop's prompt is a file's (loop.md) or
      // dawg-code's, never the person's words, so nothing it names is read.
      ...(loopFile === null
        ? {}
        : { options: { command: { name: "loop", args: ctx.args.trim() }, persons: false } }),
    };
  },
};

function oneLine(value: string, max = 80): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Markdown inline code that a backtick in the text cannot break out of. */
function code(value: string): string {
  return `\`${value.replace(/`/g, "'")}\``;
}

export const tasksCommand: SlashCommand = {
  name: "tasks",
  description: "List scheduled prompts, loops, background commands and monitors; cancel one",
  argumentHint: "[cancel <id>]",
  async run(ctx): Promise<CommandResult> {
    const runner = ctx.session.schedules;
    const [verb, id, extra] = ctx.args.split(/\s+/).filter((p) => p !== "");
    if (verb !== undefined) {
      if ((verb !== "cancel" && verb !== "stop") || id === undefined || extra !== undefined) {
        throw new CommandError(ctx.name, "Use /tasks to list, or /tasks cancel <id>.");
      }
      if (runner?.get(id) != null || runner?.selfPacedLoop === id) {
        runner?.delete(id);
        return { kind: "output", text: `Cancelled ${code(id)}.` };
      }
      // Round 7: a workflow run, by its run id.
      const workflows = ctx.session.agents?.workflows ?? null;
      const run = workflows?.list().find((r) => r.runId === id);
      if (workflows !== null && run !== undefined) {
        if (run.status !== "running")
          return { kind: "output", text: `${code(id)} had already ended.` };
        await workflows.stop(id);
        return { kind: "output", text: `Stopped ${code(id)} and its agents.` };
      }
      const background = ctx.session.background().find((t) => t.taskId === id);
      if (background !== undefined) {
        if (background.status !== "running") {
          return { kind: "output", text: `${code(id)} had already ended.` };
        }
        await ctx.session.stopBackground(id);
        return { kind: "output", text: `Stopped ${code(id)}.` };
      }
      throw new CommandError(
        ctx.name,
        `Nothing in this session has the id ${code(oneLine(id, 40))}.`,
      );
    }
    const lines: string[] = [];
    const state = runner?.state() ?? null;
    if (state !== null) {
      lines.push("**Scheduled prompts and loops**");
      if (state.tasks.length === 0 && runner?.selfPacedLoop == null) lines.push("None.");
      for (const t of state.tasks) {
        const kind =
          t.loop === "fixed"
            ? "loop"
            : t.loop === "self-paced"
              ? "self-paced loop"
              : t.durable === true
                ? "durable task (this folder's)"
                : "task";
        const reason = t.reason === null ? "" : ` (${oneLine(t.reason, 60)})`;
        // Review (round 8): where a durable task runs, or that it does not.
        const runs = durableRunNote(t);
        const where = runs === null ? "" : ` (${runs})`;
        lines.push(
          `- ${code(t.id)} ${kind}, ${t.humanSchedule}${reason}${where}: next run ${runner?.timeText(t.nextFireAt)}. ${oneLine(t.prompt)}`,
        );
      }
      const loop = runner?.selfPacedLoop ?? null;
      if (loop !== null && !state.tasks.some((t) => t.id === loop)) {
        lines.push(`- ${code(loop)} self-paced loop: an iteration is running now.`);
      }
      lines.push(state.inactiveReason ?? ONLY_WHILE_OPEN);
      // Round 8: durable tasks outlast the session, but still run only while dawg runs.
      if (state.tasks.some((t) => t.durable === true)) lines.push(DURABLE_WHILE_OPEN);
      const problem = runner?.durableProblem() ?? null;
      if (problem !== null) lines.push(problem);
      lines.push("");
    }
    const background = ctx.session.background();
    lines.push("**Background commands and monitors**");
    const running = background.filter((t) => t.status === "running");
    if (running.length === 0) lines.push("None running.");
    for (const t of running) {
      const what = t.description ?? t.command;
      const deadline =
        t.monitor === undefined || runner === null
          ? ""
          : `, stops at ${runner.timeText(t.monitor.deadlineAt)}`;
      lines.push(
        `- ${code(t.taskId)} ${t.monitor === undefined ? "command" : "monitor"}${deadline}: ${oneLine(what)}`,
      );
    }
    // Round 7: workflow runs that are going.
    const runs = (ctx.session.agents?.workflows.list() ?? []).filter((r) => r.status === "running");
    if (runs.length > 0) {
      lines.push("", "**Workflows**");
      for (const r of runs) {
        const done = r.phases.reduce((sum, p) => sum + p.counts.completed, 0);
        lines.push(
          `- ${code(r.runId)} workflow ${oneLine(r.name, 60)}: ${done} of ${r.agentCount} agents done.`,
        );
      }
    }
    lines.push("", "Cancel or stop one with /tasks cancel <id>.");
    return { kind: "output", text: lines.join("\n") };
  },
};
