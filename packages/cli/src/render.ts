/** Plain-text renderings of tool calls, diffs and requests, for the terminal and for logs. */
import path from "node:path";
import { HANDOFFS } from "@dawg/engine";
import {
  type ContentPart,
  type DiffDisplay,
  type EventPayload,
  type PermissionRequest,
  type SubagentInfo,
  type ToolDisplay,
  scriptLines as visibleScriptLines,
  visibleText,
  type WorkflowPhase,
  type WorkflowPlan,
  type WorkflowRun,
} from "@dawg/protocol";

function shortPath(file: string, cwd: string): string {
  const rel = path.relative(cwd, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
}

function oneLine(text: string, max = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

/** What a call is about, in a few words: the file, the command, the pattern. */
export function describeInput(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): string {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : null);
  const file = str("file_path") ?? str("path");
  switch (toolName) {
    case "Read":
    case "Write":
    case "Edit":
      return file === null ? "" : shortPath(file, cwd);
    case "Bash":
      return oneLine(str("command") ?? "");
    // Round 6: scheduling and monitors.
    case "Monitor":
      return `${oneLine(str("description") ?? "", 40)}: ${oneLine(str("command") ?? "", 60)}`;
    case "CronCreate":
      return `${str("cron") ?? "?"}${input.recurring === false ? " (once)" : ""}: ${oneLine(str("prompt") ?? "", 60)}`;
    case "CronDelete":
      return str("id") ?? "";
    case "ScheduleWakeup":
      return input.stop === true
        ? "stop the loop"
        : typeof input.delaySeconds === "number"
          ? `in ${input.delaySeconds}s${str("reason") === null ? "" : `: ${oneLine(str("reason") ?? "", 60)}`}`
          : "";
    case "Glob":
    case "Grep": {
      const pattern = str("pattern") ?? "";
      return file === null ? pattern : `${pattern} in ${shortPath(file, cwd)}`;
    }
    case "TodoWrite":
      return Array.isArray(input.todos) ? `${input.todos.length} tasks` : "";
    case "ExitPlanMode":
      return "plan ready";
    case "Agent": {
      const type = str("subagent_type") ?? "general-purpose";
      const background = input.run_in_background === true ? ", in the background" : "";
      const name = str("name");
      return `${type}${name === null ? "" : ` "${oneLine(name, 40)}"`}: ${oneLine(str("description") ?? "")}${background}`;
    }
    case "SendMessage":
      return `to ${str("to") ?? "?"}: ${oneLine(str("message") ?? "", 60)}`;
    // Round 7: a workflow, by its saved name, its file or as a script of the model's.
    case "Workflow": {
      const scriptPath = str("scriptPath");
      const which = str("name") ?? (scriptPath === null ? "script" : shortPath(scriptPath, cwd));
      const title = str("title") ?? str("description");
      const resume = str("resumeFromRunId");
      // Review (round 8): written out as the plan is, since the person approves what this names.
      return `${shown(which, 60)}${title === null ? "" : `: ${shown(title, 60)}`}${resume === null ? "" : `, relaunching ${shown(resume, 40)}`}`;
    }
    // Phase 6, milestone 9: what a dawg suggests, written out as its card shows it.
    case "DawgCreate":
      return `${shown(str("name") ?? "", 60)}, ${shown(str("role") ?? "", 40)}`;
    case "DawgEdit":
      return ["name", "role", "description", "instructions"]
        .filter((field) => str(field) !== null)
        .join(", ");
    default: {
      const json = JSON.stringify(input);
      return json === "{}" ? "" : oneLine(json);
    }
  }
}

function textOf(content: readonly ContentPart[]): string {
  return content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function displaySummary(display: ToolDisplay | null): string {
  if (display === null) return "";
  switch (display.kind) {
    case "diff":
      return ` (+${display.additions} -${display.deletions})`;
    case "file":
      return ` (${display.lineCount} lines)`;
    case "command":
      return display.exitCode === null ? "" : ` (exit ${display.exitCode})`;
    case "search":
      return ` (${display.resultCount} results)`;
    case "web-fetch":
      return display.redirectUrl === null
        ? ` (${display.status}, ${display.chars} characters)`
        : ` (moved to ${display.redirectUrl})`;
    case "web-search":
      return ` (${display.results.length} results)`;
    case "mcp":
      return ` (the ${display.server} server's ${display.tool}${display.savedTo === null ? "" : `, saved whole to ${display.savedTo}`})`;
  }
}

/** One line for a finished call: what it did and how it ended. */
export function toolLine(
  started: { toolName: string; input: Record<string, unknown> } | undefined,
  finished: EventPayload<"tool.finished">,
  cwd: string,
): string {
  const name = finished.toolName;
  const what = started === undefined ? "" : describeInput(name, started.input, cwd);
  const head = what === "" ? name : `${name} ${what}`;
  const first = oneLine(textOf(finished.content), 100);
  switch (finished.outcome) {
    case "success":
      return `* ${head}: done${displaySummary(finished.display)}`;
    case "error":
      return `* ${head}: failed${first === "" ? "" : `: ${first}`}`;
    case "denied":
      return `* ${head}: denied${first === "" ? "" : `: ${first}`}`;
    case "invalid":
      return `* ${head}: invalid call${first === "" ? "" : `: ${first}`}`;
    case "interrupted":
      return `* ${head}: interrupted`;
  }
}

/**
 * Added (Phase 5, round 7): the line under a call auto mode's safety check let run without
 * asking, with its reason, or null. Indented, so it reads as part of the call above it.
 */
export function autoModeLine(finished: EventPayload<"tool.finished">): string | null {
  const check = finished.autoMode;
  if (check === undefined || check.decision !== "allow") return null;
  return `  Allowed by auto mode: ${oneLine(check.reason, 160)}`;
}

/**
 * Added (Phase 4, sandbox): the line under a shell command the sandbox stopped from doing
 * something, or null. Indented, so it reads as part of the call above it.
 */
export function sandboxLine(display: ToolDisplay | null): string | null {
  if (display?.kind !== "command" || display.sandbox === undefined) return null;
  const blocked = display.sandbox.blocked;
  if (blocked.length === 0) return null;
  return `  Blocked by the sandbox: ${blocked.join("; ")}`;
}

/** Why a command would run outside the sandbox, for a permission request; null inside or off. */
function outsideReason(request: PermissionRequest): string | null {
  const sandbox = request.sandbox;
  if (sandbox === undefined || sandbox.placement !== "outside") return null;
  switch (sandbox.reason) {
    case "retry":
      return "Runs outside the sandbox: the sandbox blocked it, and it is being tried again without it.";
    case "excluded":
      return "Runs outside the sandbox: it is one of the commands excluded from it in the settings.";
    case "unavailable":
      return "Runs outside the sandbox: the sandbox cannot run on this system.";
    default:
      return "Runs outside the sandbox.";
  }
}

/** A compact unified diff, at most `maxLines` lines of changes and context. */
export function diffLines(display: DiffDisplay, cwd: string, maxLines = 24): string[] {
  const out = [
    `  ${display.created ? "new file " : ""}${shortPath(display.filePath, cwd)} (+${display.additions} -${display.deletions})`,
  ];
  let shown = 0;
  let total = 0;
  for (const hunk of display.hunks) {
    total += hunk.lines.length + 1;
    if (shown >= maxLines) continue;
    out.push(`  @@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    shown += 1;
    for (const line of hunk.lines) {
      if (shown >= maxLines) break;
      out.push(`  ${line}`);
      shown += 1;
    }
  }
  if (total > shown) out.push(`  ... ${total - shown} more lines`);
  return out;
}

export function permissionLines(request: PermissionRequest, cwd: string): string[] {
  // A subagent's request is raised in its parent's session: say which agent asks.
  const who =
    request.agent === undefined
      ? ""
      : ` (${request.agent.agentId}, ${request.agent.agentType} agent: ${oneLine(request.agent.description, 60)})`;
  // Phase 6, milestone 6 (review): a teammate's ask, raised in the chat that started its chain, is
  // the teammate's, not the chat's dawg's.
  // Never `request.dawg`: that is a dawg proposed (milestone 9).
  const dawg = request.askedBy === undefined ? "" : `, ${HANDOFFS.askedBy(request.askedBy)}`;
  const lines = [`Permission needed${dawg}${who}: ${request.title}`];
  // The first handoff to a teammate: what the sender asked, and what "always" keeps.
  const grant = request.dawgGrant;
  if (grant !== undefined) {
    lines.push(`  ${HANDOFFS.cardAsked(grant.from.name, visibleText(grant.message))}`);
    if (request.reason !== "") lines.push(`  ${request.reason}`);
    lines.push(`  ${HANDOFFS.cardAlways(grant.from, grant.to)}`);
    return lines;
  }
  const scheduled = scheduledPromptLines(request);
  if (scheduled !== null) lines.push(...scheduled);
  else {
    const what = describeInput(request.toolName, request.input, cwd);
    lines.push(`  ${request.toolName}${what === "" ? "" : ` ${what}`}`);
  }
  if (request.reason !== "") lines.push(`  ${request.reason}`);
  const outside = outsideReason(request);
  if (outside !== null) lines.push(`  ${outside}`);
  if (request.display?.kind === "diff") lines.push(...diffLines(request.display, cwd, 16));
  if (request.workflow !== undefined) lines.push(...workflowPlanLines(request.workflow, cwd));
  return lines;
}

/**
 * Added (round 4): an agent definition's `color` as a terminal colour: the basic colours where
 * there is one, the 256-colour palette for orange and pink.
 */
const AGENT_COLOURS: Readonly<Record<string, string>> = {
  red: "31",
  green: "32",
  yellow: "33",
  blue: "34",
  purple: "35",
  cyan: "36",
  orange: "38;5;208",
  pink: "38;5;213",
};

/**
 * Whether the terminal shows colour: standard output is a terminal, NO_COLOR is not set (the
 * no-color.org convention) and TERM is not "dumb".
 */
export function colourOn(io: { stdout: { isTTY?: boolean }; env: NodeJS.ProcessEnv }): boolean {
  return io.stdout.isTTY === true && (io.env.NO_COLOR ?? "") === "" && io.env.TERM !== "dumb";
}

/**
 * One compact line about a subagent, for each change of its state: "[agent-1 Explore] Find the
 * port: running", or with the name the model gave it, `[agent-2 "reviewer" code-reviewer]`.
 * With `colour`, the bracket is drawn in the agent's colour; the words say the same without it.
 */
export function agentLine(agent: SubagentInfo, options: { colour?: boolean } = {}): string {
  const named = agent.name == null ? "" : ` "${oneLine(agent.name, 40)}"`;
  const tag = `[${agent.agentId}${named} ${agent.agentType}]`;
  const code = agent.color == null ? undefined : AGENT_COLOURS[agent.color];
  const shown =
    options.colour === true && code !== undefined ? `\u001b[${code}m${tag}\u001b[39m` : tag;
  const head = `${shown} ${oneLine(agent.description, 60)}`;
  const uses = agent.toolUses === 1 ? "1 tool use" : `${agent.toolUses} tool uses`;
  switch (agent.status) {
    case "queued":
      return `${head}: queued${agent.queuePosition === null ? "" : ` (${agent.queuePosition} in line for the model)`}`;
    case "running":
      return `${head}: running${agent.background ? " in the background" : ""}${agent.worktree === null ? "" : ` in ${agent.worktree.path}`}`;
    case "completed":
      return `${head}: done, ${uses}`;
    case "failed":
      return `${head}: failed${agent.error === null ? "" : `: ${oneLine(agent.error.message)}`}`;
    case "stopped":
      return `${head}: stopped${agent.stoppedByPerson === true ? " by you" : ""}`;
  }
}

// -------------------------------------------------------------------------------------------
// Added (Phase 5, round 7): workflows
// -------------------------------------------------------------------------------------------

/**
 * Text with what could hide or reorder part of it written out as `\u{…}` (review, round 8: the
 * shared `visibleText` of @dawg/protocol, so every client writes out the same characters). A
 * script under review is printed as it is, and any of these could hide part of it on screen.
 */
const visible = visibleText;

/** One line of a plan's text: written out first, so folding white space cannot hide anything. */
function shown(text: string, max: number): string {
  return oneLine(visible(text), max);
}

/**
 * Review (round 8): a durable scheduled prompt as its permission prompt prints it: control
 * characters (C0 but tab, DEL, C1), direction-changing ones, and the ones that take no space or
 * look like nothing (zero-width, line and paragraph separators, word joiners, the byte order
 * mark, soft hyphen, variation selectors, Hangul fillers, tag characters) written out as
 * `\u{...}`, so nothing in it hides from the person.
 */
export function visiblePrompt(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it finds
    // biome-ignore lint/suspicious/noMisleadingCharacterClass: with u, each code point is matched alone
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u115f\u1160\u180e\u200b-\u200f\u2028-\u202f\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}]/gu,
    (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`,
  );
}

/**
 * Review (round 8): a durable CronCreate's prompt runs later with no one asked first, so its
 * permission prompt shows the schedule and the whole prompt, line by line, with any character
 * that could hide something written out (`visiblePrompt`). Null for other tools.
 */
export function scheduledPromptLines(request: PermissionRequest): string[] | null {
  const { cron, prompt } = request.input;
  if (request.toolName !== "CronCreate" || typeof cron !== "string" || typeof prompt !== "string") {
    return null;
  }
  const repeats = request.input.recurring === false ? "once" : "repeats";
  return [
    `  CronCreate, schedule ${visiblePrompt(cron)} (${repeats})`,
    "  Prompt it will send:",
    ...prompt.split(/\r?\n/).map((line) => `    ${visiblePrompt(line)}`),
  ];
}

/**
 * What a workflow's permission prompt shows before the run starts: where the script comes from,
 * what it says it does, its phases and arguments. The script itself is one key away (v), so a
 * long one does not push the question off the screen.
 */
export function workflowPlanLines(plan: WorkflowPlan, cwd: string): string[] {
  const file = plan.path === null ? "" : visible(shortPath(plan.path, cwd));
  const from =
    plan.source === "inline"
      ? "a script the model wrote for this task"
      : plan.source === "project"
        ? `saved in this project (${file})`
        : plan.plugin !== undefined
          ? `from the plugin ${shown(plan.plugin, 60)} (${file})`
          : plan.source === "user"
            ? `one of your saved workflows (${file})`
            : `the script in ${file}`;
  const lines = [`  Workflow ${shown(plan.name, 60)}: ${from}`];
  if (plan.description.trim() !== "") lines.push(`  ${shown(plan.description, 160)}`);
  if (plan.phases.length > 0) {
    lines.push(`  Phases: ${shown(plan.phases.map((p) => p.title).join(", "), 160)}`);
  }
  if (plan.args !== null) lines.push(`  Arguments: ${shown(plan.args, 160)}`);
  if (plan.resumeFrom !== null) {
    lines.push(
      `  Relaunches ${plan.resumeFrom}: agents that finished there give their recorded results.`,
    );
  }
  const count = scriptLines(plan).length;
  lines.push(
    `  Its agents work in the background under this session's permissions. The script is ${count === 1 ? "1 line" : `${count} lines`}: v shows it.`,
  );
  return lines;
}

/**
 * The whole script, with line numbers, for reading before a run is allowed. Lines break where the
 * interpreter breaks them (review, round 8, the shared `scriptLines`): a lone carriage return,
 * U+2028 or U+2029 is written out where it is and breaks the line here too, so code after it
 * never reads as part of a comment.
 */
export function scriptLines(plan: WorkflowPlan): string[] {
  const lines = visibleScriptLines(plan.script);
  const width = String(lines.length).length;
  return lines.map((line, i) => `  ${String(i + 1).padStart(width)}  ${line}`);
}

function total(phase: WorkflowPhase): number {
  const c = phase.counts;
  return c.pending + c.queued + c.running + c.completed + c.failed + c.stopped;
}

function busy(phase: WorkflowPhase): boolean {
  return phase.counts.pending + phase.counts.queued + phase.counts.running > 0;
}

/** A phase has finished once its agents have, and the run has moved on to another or ended. */
function phaseDone(run: WorkflowRun, phase: WorkflowPhase): boolean {
  if (total(phase) === 0 || busy(phase)) return false;
  return run.status !== "running" || run.phases.some((other) => other !== phase && busy(other));
}

function agents(count: number): string {
  return count === 1 ? "1 agent" : `${count} agents`;
}

/**
 * The lines one update of a workflow run adds, given the last update shown for the same run
 * (undefined for its first): the run starting, phases starting and finishing, agents failing,
 * new `log()` lines and the run ending. Single agents' progress is left out, so a wide fan-out
 * stays readable; /tasks lists the runs, and the app's Tasks pane shows every agent.
 */
export function workflowLines(run: WorkflowRun, previous: WorkflowRun | undefined): string[] {
  const tag = `[${run.runId} ${visible(oneLine(run.name, 40))}]`;
  const out: string[] = [];
  if (previous === undefined) {
    const about = run.description.trim() === "" ? "" : `: ${visible(oneLine(run.description))}`;
    const resumed = run.resumedFrom === null ? "" : ` (relaunching ${run.resumedFrom})`;
    out.push(`${tag} started${resumed}${about}`);
  }
  for (const note of run.notes.slice(previous?.notes.length ?? 0)) {
    out.push(`${tag} note: ${visible(oneLine(note, 200))}`);
  }
  const before = new Map((previous?.phases ?? []).map((p) => [p.title, p]));
  for (const phase of run.phases) {
    const was = before.get(phase.title);
    const name =
      phase.title === null ? "Before the first phase" : visible(oneLine(phase.title, 60));
    if (total(phase) > 0 && (was === undefined || total(was) === 0))
      out.push(`${tag} ${name}: started`);
    const failedBefore = new Set(
      (was?.agents ?? []).filter((a) => a.state === "failed").map((a) => a.index),
    );
    // Round 8: an agent that started over (stalled, lost its reply, or restarted by the person).
    const attemptBefore = new Map((was?.agents ?? []).map((a) => [a.index, a.attempt ?? 1]));
    for (const agent of phase.agents) {
      const attempt = agent.attempt ?? 1;
      if (attempt > 1 && attempt !== (attemptBefore.get(agent.index) ?? 1)) {
        const why =
          agent.retryReason === "stalled"
            ? ", after it stalled"
            : agent.retryReason === "lost_reply"
              ? ", after its reply broke off"
              : agent.retryReason === "restarted"
                ? ", restarted by you"
                : "";
        out.push(
          `${tag} agent ${agent.index + 1} "${visible(oneLine(agent.label, 40))}" started over (attempt ${attempt}${why})`,
        );
      }
    }
    for (const agent of phase.agents) {
      if (agent.state !== "failed" || failedBefore.has(agent.index)) continue;
      const why = agent.error === null ? "" : `: ${visible(oneLine(agent.error, 120))}`;
      out.push(
        `${tag} agent ${agent.index + 1} "${visible(oneLine(agent.label, 40))}" failed${why}`,
      );
    }
    const doneBefore = previous !== undefined && was !== undefined && phaseDone(previous, was);
    if (phaseDone(run, phase) && !doneBefore) {
      const c = phase.counts;
      const extra = [
        c.failed > 0 ? `${c.failed} failed` : "",
        c.stopped > 0 ? `${c.stopped} stopped` : "",
      ]
        .filter((part) => part !== "")
        .join(", ");
      out.push(`${tag} ${name}: done, ${agents(total(phase))}${extra === "" ? "" : ` (${extra})`}`);
    }
  }
  for (const line of newLogs(previous?.logs ?? [], run.logs)) {
    out.push(`${tag} ${visible(oneLine(line, 200))}`);
  }
  // Round 8: pausing and resuming, and the large-workflow warning once it appears.
  if (run.status === "running" && previous !== undefined) {
    if (run.paused === true && previous.paused !== true) out.push(`${tag} paused`);
    if (run.paused !== true && previous.paused === true) out.push(`${tag} resumed`);
  }
  if (run.warning !== undefined && previous?.warning === undefined) {
    out.push(`${tag} ${visible(oneLine(run.warning, 300))}`);
  }
  if (run.status !== "running" && (previous === undefined || previous.status === "running")) {
    const why = run.error === null ? "" : `: ${visible(oneLine(run.error, 200))}`;
    out.push(
      run.status === "completed"
        ? `${tag} done, ${agents(run.agentCount)}`
        : `${tag} ${run.status}${why}`,
    );
  }
  return out;
}

/**
 * The log lines not shown yet. An update carries only the latest few, so the earlier list's
 * longest tail that starts the new one marks where the new lines begin.
 */
function newLogs(seen: readonly string[], now: readonly string[]): readonly string[] {
  for (let start = 0; start < seen.length; start += 1) {
    const tail = seen.slice(start);
    if (tail.length <= now.length && tail.every((line, i) => line === now[i])) {
      return now.slice(tail.length);
    }
  }
  return now;
}
