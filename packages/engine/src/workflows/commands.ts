/**
 * Round 7 follow-up: workflows as slash commands, and `/workflows`.
 *
 * Saved workflows run as `/<meta.name>`, and a plugin's as `/<plugin>:<meta.name>`; the text
 * after the command is the script's `args` (workflows page, "Saved workflows" and "Plugin
 * workflows"). The command does not run the script itself: it starts a turn whose first step is
 * the `Workflow` call for it, made for the person, and that call takes the tool's own path. So the
 * plan is shown, the permission rules and hooks apply, the approved script's digest is checked
 * when it starts, and a project's saved workflow still waits for the person's approval in code
 * approvals. Nothing here can start a run that the Workflow tool would refuse.
 *
 * A name that clashes keeps the existing command: dawg's own, then skills and custom commands, then
 * workflows (../skills/commands.ts). Names that start with `mcp__` are kept for MCP servers'
 * prompts, which are added after (F4 review, finding 2): a workflow so named gets no command and
 * runs only through the Workflow tool. The compatibility report and `/workflows` say which name
 * each one got, or why it got none.
 *
 * `/workflows` lists the session's runs with their status, current phase and agent counts, and
 * `/workflows stop <id>` stops one the way Stop in the Tasks pane does. dawg's line-based CLI has
 * no live list, so the keys of the documented one are words instead (round 8): `/workflows <id>`
 * shows one run with its agents by number, and `pause`, `resume` (p), `restart <id> <agent>` (r)
 * and `save <id> [name]` (s) do what the Tasks pane's buttons do. Saving goes to the project's
 * `.dawg/workflows` (`--user`: `~/.dawg/workflows`) and replaces a file only with `--replace`.
 */

import { commandNameOf } from "@dawg/compat";
import {
  type CommandInfo,
  visibleLine,
  type WorkflowAgent,
  type WorkflowRun,
} from "@dawg/protocol";
import {
  CommandError,
  type CommandResult,
  type SlashCommand,
  type WorkflowCommandCall,
} from "../commands/types.ts";
import { leavesOut } from "../prompt/sets.ts";
import { RuntimeError } from "../runtime/errors.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { WorkflowManager } from "./manager.ts";
import type { SavedWorkflow } from "./saved.ts";
import { WORKFLOW_TOOL_NAME } from "./tool.ts";
import { ultracodeAnswer } from "./ultracode.ts";

/** A description for the `/` menu and `/help`: one line, kept short. */
const MAX_MENU_DESCRIPTION = 200;
/** The most runs `/workflows` lists, newest first. */
const MAX_LISTED_RUNS = 50;
/** The most characters of args a command passes on; the Workflow tool shows them in the plan. */
export const MAX_COMMAND_ARGS_CHARS = 32 * 1024;
/** The start MCP servers' prompt commands have (`/mcp__server__prompt`); no workflow takes it. */
export const MCP_PROMPT_PREFIX = "mcp__";
/** The most workflow names `/workflows` lists as kept from the `/` menu. */
const MAX_LISTED_RESERVED = 20;

/**
 * One line of text from a script or a person, safe to show. Review (round 8): what could hide or
 * reorder part of it is written out as `\u{…}`, as every client writes it (@dawg/protocol's
 * `visibleLine`), default-ignorable characters and lone surrogates included.
 */
function oneLine(value: string, max: number): string {
  return visibleLine(value, max);
}

/** Markdown inline code that a backtick in the text cannot break out of. */
function code(value: string): string {
  return `\`${value.replace(/`/g, "'")}\``;
}

function menuDescription(saved: SavedWorkflow): string {
  const line = oneLine(saved.parsed?.meta.description ?? "", MAX_MENU_DESCRIPTION).replace(
    /[.!?…]+$/,
    "",
  );
  if (line !== "") return line;
  return saved.plugin === null
    ? "A saved workflow"
    : `A workflow from the plugin ${saved.plugin.name}`;
}

/**
 * The command name a saved or plugin workflow is typed as, or null when its name cannot be typed
 * as one (a dot, a leading digit). Lowercase, as every command name is.
 */
export function workflowCommandName(saved: SavedWorkflow): string | null {
  return commandNameOf(saved.name);
}

/** Whether a command name is kept for MCP servers' prompts, so no workflow may take it. */
export function reservedForMcpPrompts(commandName: string): boolean {
  return commandName.startsWith(MCP_PROMPT_PREFIX);
}

function usable(saved: SavedWorkflow): boolean {
  return saved.problem === null && saved.parsed !== null && saved.shadowedBy === null;
}

function byName(a: SavedWorkflow, b: SavedWorkflow): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * The workflows that can run but get no command because their name starts with `mcp__`, by
 * name. They still run through the Workflow tool.
 */
export function workflowsKeptForMcp(manager: WorkflowManager): SavedWorkflow[] {
  return [...manager.saved.byName.values()]
    .filter((saved) => {
      const name = usable(saved) ? workflowCommandName(saved) : null;
      return name !== null && reservedForMcpPrompts(name);
    })
    .sort(byName);
}

/** The slash command for one saved or plugin workflow that can run, or null. */
export function workflowCommand(
  saved: SavedWorkflow,
  manager: WorkflowManager,
): SlashCommand | null {
  if (!usable(saved)) return null;
  const name = workflowCommandName(saved);
  if (name === null || reservedForMcpPrompts(name)) return null;
  const workflowName = saved.name;
  // A plugin's goes with its plugin's scope, as its skills do; one saved in a folder with its own.
  const source = saved.source.scope === "user" ? "user" : "project";
  return {
    name,
    description: menuDescription(saved),
    argumentHint: "[args]",
    source,
    kind: "command",
    workflow: true,
    ...(saved.plugin === null ? {} : { plugin: saved.plugin.name }),
    async run(ctx): Promise<CommandResult> {
      const session = ctx.session;
      if (session.busy) {
        throw new RuntimeError("SessionBusy", `/${name} has to wait until the current turn ends.`);
      }
      // The same settings that turn the Workflow tool off turn its commands off.
      const off = manager.off();
      if (off !== null) throw new CommandError(name, off);
      if (ctx.args.length > MAX_COMMAND_ARGS_CHARS) {
        throw new CommandError(
          name,
          `The text after /${name} is ${ctx.args.length.toLocaleString("en-US")} characters; a workflow command takes at most ${MAX_COMMAND_ARGS_CHARS.toLocaleString("en-US")}.`,
        );
      }
      // UserPromptExpansion hooks may stop it, as they may any command from files.
      const blocked = await session.commandExpansionHooks({
        expansionType: "slash_command",
        name,
        args: ctx.args,
        source: source === "user" ? "userSettings" : "projectSettings",
      });
      if (blocked !== null) throw new CommandError(name, blocked);
      const call: WorkflowCommandCall = {
        name: workflowName,
        ...(ctx.args === "" ? {} : { args: ctx.args }),
      };
      const typed = `/${name}${ctx.args === "" ? "" : ` ${ctx.args}`}`;
      return {
        kind: "prompt",
        prompt: { content: [{ type: "text", text: typed }] },
        text: null,
        options: { command: { name, args: ctx.args }, workflowCall: call },
      };
    },
  };
}

/**
 * The session's workflow commands: each saved or plugin workflow that can run and whose name can
 * be typed, by name. Two that type the same (names that differ only in case) give the first.
 */
export function workflowCommands(manager: WorkflowManager): SlashCommand[] {
  const out: SlashCommand[] = [];
  const taken = new Set<string>();
  for (const saved of [...manager.saved.byName.values()].sort(byName)) {
    const command = workflowCommand(saved, manager);
    if (command === null || taken.has(command.name)) continue;
    taken.add(command.name);
    out.push(command);
  }
  return out;
}

/**
 * Round 8: the session's workflow commands as a client lists them (`workflowCommands.updated`),
 * for when they change while it is open. The client keeps its other commands first, as the
 * session's registry does.
 */
export function workflowCommandInfos(
  manager: WorkflowManager,
): Array<CommandInfo & { workflow: true }> {
  return workflowCommands(manager).map((c) => ({
    name: c.name,
    description: c.description,
    argumentHint: c.argumentHint,
    source: c.source ?? "user",
    kind: "command" as const,
    ...(c.plugin === undefined ? {} : { plugin: c.plugin }),
    workflow: true as const,
  }));
}

/** Why a workflow named `mcp__…` has no command, for the report and `/workflows`. */
const KEPT_FOR_MCP_NOTE = `Not offered as a slash command: command names that start with ${MCP_PROMPT_PREFIX} are kept for MCP servers' prompts. The model still runs it by name.`;

/**
 * For the compatibility report: the command each saved or plugin workflow that can run gets, or
 * why it gets none. `taken`: names already in use (dawg's own commands, skills and custom
 * commands), which keep them. Follows `workflowCommands` and the session's registry.
 */
export function workflowCommandNotes(
  saved: readonly SavedWorkflow[],
  taken: ReadonlySet<string>,
): Map<SavedWorkflow, string> {
  const notes = new Map<SavedWorkflow, string>();
  const byCommand = new Map<string, SavedWorkflow>();
  for (const workflow of saved.filter(usable).sort(byName)) {
    const name = workflowCommandName(workflow);
    if (name === null) {
      notes.set(
        workflow,
        `Not offered as a slash command: “${oneLine(workflow.name, 80)}” cannot be typed as one (a command starts with a letter and holds letters, digits, dashes and underscores). The model still runs it by name.`,
      );
    } else if (reservedForMcpPrompts(name)) {
      notes.set(workflow, KEPT_FOR_MCP_NOTE);
    } else if (taken.has(name)) {
      notes.set(
        workflow,
        `Not offered as /${name}: that name is already a command or skill, which keeps it. The model still runs it by name.`,
      );
    } else {
      const earlier = byCommand.get(name);
      if (earlier !== undefined) {
        notes.set(
          workflow,
          `Not offered as /${name}: the workflow “${oneLine(earlier.name, 80)}” has that command. The model still runs it by name.`,
        );
      } else {
        byCommand.set(name, workflow);
        notes.set(workflow, `Runs as /${name}, with the text after the command as its args.`);
      }
    }
  }
  return notes;
}

/**
 * The note that goes with a workflow command's prompt: the call that follows came from the
 * command, not from the model, which reports on it rather than starting the workflow again.
 */
export function workflowCommandNote(call: WorkflowCommandCall): string {
  const what =
    call.args === undefined ? "without arguments" : "with the text after the command as its args";
  return `The workflow "${oneLine(call.name, 80)}" was run as a slash command, ${what}, so dawg made the Workflow call below; its result follows. Do not call Workflow again for this request: report what happened and, if the run started, that its results arrive when it ends.`;
}

// ---------------------------------------------------------------------------------------------
// /workflows
// ---------------------------------------------------------------------------------------------

/**
 * The phase a run is in: the last one with agents at work while it runs, else the last one any
 * agent reached. Null before the first agent, or when its agents had no phase.
 */
function currentPhase(run: WorkflowRun): string | null {
  let working: string | null = null;
  let reached: string | null = null;
  for (const phase of run.phases) {
    const c = phase.counts;
    const busy = c.pending + c.queued + c.running;
    if (busy > 0) working = phase.title ?? working;
    if (busy + c.completed + c.failed + c.stopped > 0) reached = phase.title ?? reached;
  }
  return run.status === "running" ? (working ?? reached) : reached;
}

function countsText(run: WorkflowRun): string {
  const total = { waiting: 0, running: 0, done: 0, failed: 0, stopped: 0 };
  for (const phase of run.phases) {
    total.waiting += phase.counts.pending + phase.counts.queued;
    total.running += phase.counts.running;
    total.done += phase.counts.completed;
    total.failed += phase.counts.failed;
    total.stopped += phase.counts.stopped;
  }
  const parts = [`${run.agentCount} ${run.agentCount === 1 ? "agent" : "agents"}`];
  if (total.running > 0) parts.push(`${total.running} running`);
  if (total.waiting > 0) parts.push(`${total.waiting} waiting`);
  if (total.done > 0) parts.push(`${total.done} done`);
  if (total.failed > 0) parts.push(`${total.failed} failed`);
  if (total.stopped > 0) parts.push(`${total.stopped} stopped`);
  return parts.join(", ");
}

function statusWord(run: WorkflowRun): string {
  return run.status === "running" && run.paused === true ? "paused" : run.status;
}

function runLine(run: WorkflowRun): string {
  const phase = currentPhase(run);
  const at = phase === null ? "" : `, phase ${code(oneLine(phase, 60))}`;
  const why =
    run.status === "failed" || run.status === "stopped"
      ? run.error === null
        ? ""
        : ` (${oneLine(run.error, 100)})`
      : "";
  const large = run.warning === undefined ? "" : " Large workflow.";
  return `- ${code(run.runId)} ${code(oneLine(run.name, 60))}: ${statusWord(run)}${why}${at}; ${countsText(run)}.${large}`;
}

const RETRY_WORDS: Record<NonNullable<WorkflowAgent["retryReason"]>, string> = {
  stalled: "after it stalled",
  lost_reply: "after its reply broke off",
  restarted: "restarted by you",
};

/** Round 8: one agent of `/workflows <id>`, by the number `/workflows restart` takes. */
function agentLine(agent: WorkflowAgent): string {
  const attempt =
    agent.attempt === undefined
      ? ""
      : `, attempt ${agent.attempt}${agent.retryReason === undefined ? "" : ` (${RETRY_WORDS[agent.retryReason]})`}`;
  const detail =
    agent.state === "running" && agent.activity !== null
      ? `: ${oneLine(agent.activity, 100)}`
      : agent.state === "failed" && agent.error !== null
        ? `: ${oneLine(agent.error, 160)}`
        : agent.state === "completed" && agent.result !== null
          ? `: ${oneLine(agent.result, 100)}`
          : "";
  const replayed = agent.replayed ? ", recorded result" : "";
  return `  - ${agent.index + 1} ${code(oneLine(agent.label, 80))}: ${agent.state}${replayed}${attempt}${detail}`;
}

/** Round 8: `/workflows <id>`: the run, its phases and the agents each shows. */
/** `/workflows <id>`: one run in detail, with the numbers `restart` takes. */
export function runDetail(run: WorkflowRun): string {
  const lines = [runLine(run)];
  if (run.warning !== undefined) lines.push("", oneLine(run.warning, 400));
  if (run.tokens !== undefined) {
    lines.push("", `Tokens so far: ${run.tokens.toLocaleString("en-US")}.`);
  }
  for (const phase of run.phases) {
    if (phase.agents.length === 0 && phase.hidden === 0) continue;
    lines.push("", phase.title === null ? "**Agents**" : `**${oneLine(phase.title, 80)}**`);
    for (const agent of phase.agents) lines.push(agentLine(agent));
    if (phase.hidden > 0) lines.push(`  - …and ${phase.hidden} more`);
  }
  if (run.status === "running") {
    lines.push(
      "",
      `${run.paused === true ? `Resume it with /workflows resume ${run.runId}` : `Pause it with /workflows pause ${run.runId}`}, restart a running agent with /workflows restart ${run.runId} <number>, or stop it with /workflows stop ${run.runId}.`,
    );
  }
  lines.push(`Save its script as a workflow with /workflows save ${run.runId} [name].`);
  return lines.join("\n");
}

const USAGE =
  "Use /workflows to list the runs, /workflows <id> to see one, or /workflows stop|pause|resume <id>, /workflows restart <id> <agent number>, /workflows save <id> [name] [--user] [--replace].";

/** For `/workflows`: the workflows named `mcp__…`, which have no command, and why. */
function keptForMcpLines(manager: WorkflowManager): string[] {
  const kept = workflowsKeptForMcp(manager);
  if (kept.length === 0) return [];
  const shown = kept.slice(0, MAX_LISTED_RESERVED).map((s) => code(oneLine(s.name, 60)));
  const more = kept.length - shown.length;
  return [
    "",
    `Not offered as slash commands: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}. Command names that start with ${MCP_PROMPT_PREFIX} are kept for MCP servers' prompts; the model still runs ${kept.length === 1 ? "it" : "them"} by name with the Workflow tool.`,
  ];
}

export const workflowsCommand: SlashCommand = {
  name: "workflows",
  description:
    "List this session's workflow runs; show, stop, pause, resume or save one, or restart one of its agents",
  argumentHint: "[<id> | stop|pause|resume <id> | restart <id> <agent> | save <id> [name]]",
  async run(ctx): Promise<CommandResult> {
    const manager = ctx.session.agents?.workflows ?? null;
    if (manager === null) {
      throw new CommandError(ctx.name, "Workflows run only in a main session.");
    }
    const words = ctx.args.split(/\s+/).filter((p) => p !== "");
    const [verb, id] = words;
    const runs = manager.list();
    const find = (runId: string | undefined): WorkflowRun => {
      if (runId === undefined) throw new CommandError(ctx.name, USAGE);
      const run = runs.find((r) => r.runId === runId);
      if (run === undefined) {
        throw new CommandError(
          ctx.name,
          `There is no workflow run ${code(oneLine(runId, 40))} in this session.`,
        );
      }
      return run;
    };
    const output = (text: string): CommandResult => ({ kind: "output", text });
    if (verb !== undefined && words.length === 1 && verb !== "stop") {
      // Round 8: one run in detail, with the numbers `restart` takes.
      return output(runDetail(find(verb)));
    }
    if (verb !== undefined) {
      switch (verb) {
        case "stop": {
          if (words.length !== 2) throw new CommandError(ctx.name, USAGE);
          const run = find(id);
          if (run.status !== "running") {
            return output(`${code(run.runId)} had already ended (${run.status}).`);
          }
          // As Stop in the Tasks pane (`workflow.cancel`): the run and every agent it started.
          const stopped = await manager.stop(run.runId);
          return output(
            stopped
              ? `Stopped ${code(run.runId)} and its agents.`
              : `${code(run.runId)} had already ended.`,
          );
        }
        case "pause": {
          if (words.length !== 2) throw new CommandError(ctx.name, USAGE);
          const run = find(id);
          const result = manager.pause(run.runId);
          return output(
            result.paused
              ? `Paused ${code(run.runId)}: no agent starts until you resume it with /workflows resume ${run.runId}; agents already working carry on.`
              : (result.reason ?? "It could not be paused."),
          );
        }
        case "resume": {
          if (words.length !== 2) throw new CommandError(ctx.name, USAGE);
          const run = find(id);
          const result = manager.resume(run.runId);
          return output(
            result.resumed
              ? `Resumed ${code(run.runId)}.`
              : (result.reason ?? "It could not be resumed."),
          );
        }
        case "restart": {
          if (words.length !== 3) throw new CommandError(ctx.name, USAGE);
          const run = find(id);
          // Numbered from 1, as /workflows <id> and the CLI's lines show them.
          const which = (words[2] ?? "").replace(/^#/, "");
          let index = /^[1-9]\d{0,5}$/.test(which) ? Number(which) - 1 : null;
          if (index === null) {
            for (const phase of run.phases) {
              const agent = phase.agents.find((a) => a.agentId === which);
              if (agent !== undefined) index = agent.index;
            }
          }
          if (index === null) {
            throw new CommandError(
              ctx.name,
              `Name the agent by its number in /workflows ${run.runId}, or by its agent id.`,
            );
          }
          const result = manager.restartAgent(run.runId, index);
          return output(
            result.restarted
              ? `Restarting agent ${index + 1} of ${code(run.runId)}: it starts over on the same task.`
              : (result.reason ?? "It could not be restarted."),
          );
        }
        case "save": {
          const run = find(id);
          const rest = words.slice(2);
          const flags = new Set(rest.filter((w) => w.startsWith("--")));
          const names = rest.filter((w) => !w.startsWith("--"));
          const unknown = [...flags].filter((f) => f !== "--user" && f !== "--replace");
          if (names.length > 1 || unknown.length > 0) throw new CommandError(ctx.name, USAGE);
          const result = await manager.save(run.runId, {
            ...(names[0] === undefined ? {} : { name: names[0] }),
            location: flags.has("--user") ? "user" : "project",
            overwrite: flags.has("--replace"),
          });
          if (result.saved) {
            return output(
              `Saved as ${code(result.path ?? "")}. Run it with /${(result.name ?? "").toLowerCase()}; the file is yours to edit from now on.`,
            );
          }
          if (result.exists) {
            return output(
              `${result.reason ?? "A file of that name is already there."} (${code(result.path ?? "")}) Nothing was written. To replace it, run /workflows save ${run.runId} ${result.name ?? ""} ${flags.has("--user") ? "--user " : ""}--replace.`,
            );
          }
          throw new CommandError(ctx.name, result.reason ?? "It could not be saved.");
        }
        default:
          throw new CommandError(ctx.name, USAGE);
      }
    }
    // Workflows turned off still list and stop the runs that started before.
    const off = manager.off();
    const lines: string[] = [];
    if (off !== null) lines.push(off, "");
    if (runs.length === 0) {
      lines.push("No workflow has run in this session.");
    } else {
      const newest = [...runs].reverse();
      const shown = newest.slice(0, MAX_LISTED_RUNS);
      lines.push("**Workflow runs**, newest first");
      for (const run of shown) lines.push(runLine(run));
      if (newest.length > shown.length) {
        lines.push(`…and ${newest.length - shown.length} earlier runs.`);
      }
      if (runs.some((r) => r.status === "running")) {
        lines.push(
          "",
          "See one with /workflows <id>; stop, pause or resume one with /workflows stop|pause|resume <id>.",
        );
      }
    }
    lines.push(...keptForMcpLines(manager));
    return { kind: "output", text: lines.join("\n") };
  },
};

/**
 * Round 8: `/effort ultracode` and `/effort ultracode off`, for this session; the effort level
 * stays as it is. Answers with what it did, or why it could not.
 */
export function ultracodeCommand(session: SessionRuntime, args: string): string {
  const rest = args.trim().split(/\s+/).slice(1).join(" ").toLowerCase();
  if (rest !== "" && rest !== "off" && rest !== "on") {
    throw new CommandError("effort", "Use /effort ultracode, or /effort ultracode off.");
  }
  const manager = session.agents?.workflows ?? null;
  if (manager === null) {
    return ultracodeAnswer(false, "workflows run only in a main session.");
  }
  const off = manager.off();
  if (off !== null) return ultracodeAnswer(false, off);
  if (leavesOut(session.promptSet, WORKFLOW_TOOL_NAME)) {
    return ultracodeAnswer(false, "this session started without the Workflow tool.");
  }
  manager.setUltracode(rest !== "off");
  return ultracodeAnswer(rest !== "off", null);
}
