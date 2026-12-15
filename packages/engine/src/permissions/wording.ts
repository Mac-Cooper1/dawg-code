/**
 * Words for people and for the model: the title and reason of a permission request, and the
 * message the model gets when a call is denied.
 */
import path from "node:path";
import type { PermissionRule } from "@dawg/compat";
import type {
  PermissionDecision,
  PermissionQuery,
  PermissionReason,
  ProjectNames,
} from "../contracts/permissions.ts";
import { GRANTS, WORDS } from "../dawgs/words.ts";
import { isCiConfigPath } from "./auto/ci.ts";

export interface WordingContext {
  /** The session's working directory, to show paths relative to it. */
  cwd?: string;
  homeDir?: string;
}

/** A path as a person reads it: relative to the working directory, or with `~` for home. */
export function displayPath(p: string, ctx: WordingContext = {}): string {
  if (ctx.cwd !== undefined) {
    const cwd = path.resolve(ctx.cwd);
    if (p === cwd) return ".";
    if (p.startsWith(`${cwd}/`)) return p.slice(cwd.length + 1);
  }
  if (ctx.homeDir !== undefined) {
    const home = path.resolve(ctx.homeDir);
    if (p === home) return "~";
    if (p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
  }
  return p;
}

function ruleOrigin(rule: PermissionRule, ctx: WordingContext): string {
  const from = rule.from;
  if (from.source === "flags") return " (from the command line)";
  if (from.source === "session") return " (added in this session)";
  if (from.path !== null) return ` in ${displayPath(from.path, ctx)}`;
  return "";
}

function oneLine(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function subjectNoun(query: PermissionQuery): string {
  switch (query.subject.kind) {
    case "command":
      return "command";
    case "edit":
      return "edit";
    case "read":
      return "read";
    default:
      return `use of ${query.toolName}`;
  }
}

/** Why the decision came out as it did, as a sentence fragment that starts in lower case. */
export function describeReason(
  reason: PermissionReason,
  query: PermissionQuery,
  ctx: WordingContext = {},
): string {
  switch (reason.type) {
    case "rule": {
      const verb =
        reason.list === "deny"
          ? "blocks"
          : reason.list === "ask"
            ? "requires approval for"
            : "allows";
      return `the ${reason.list} rule ${reason.rule.rule}${ruleOrigin(reason.rule, ctx)} ${verb} this ${subjectNoun(query)}`;
    }
    case "protected": {
      const shown = displayPath(reason.path, ctx);
      if (reason.why === "git")
        return `${shown} is git data or git configuration, which always needs approval to change`;
      if (reason.why === "settings") {
        return `${shown} is a settings or tool configuration file, which always needs approval to change`;
      }
      // Added in review (round 7).
      if (reason.why === "credentials") {
        return `${shown} holds credentials or the settings that hand them out, which always needs approval to change`;
      }
      if (reason.why === "startup") {
        return `${shown} is where programs that start by themselves are kept, which always needs approval to change`;
      }
      // Phase 6: in the words for dawgs, which are kept in one place.
      if (reason.why === "dawgs") return WORDS.protectedPath(shown);
      return `${shown} is outside the working directories`;
    }
    // Phase 6 (review).
    case "dawgs_command":
      return WORDS.dawgsCommand;
    case "critical_removal": {
      if (reason.path === null) {
        return "it removes recursively a path that is only known when it runs, which always needs approval";
      }
      const shown = displayPath(reason.path, ctx);
      const cwd = ctx.cwd === undefined ? null : path.resolve(ctx.cwd);
      const holdsCwd =
        cwd !== null &&
        (cwd === reason.path || cwd.startsWith(`${reason.path.replace(/\/$/, "")}/`));
      return holdsCwd
        ? `it would remove ${shown}, which holds the working directory`
        : `it would remove ${shown}, which always needs approval`;
    }
    case "internal_error":
      return "the permission check failed, so the safe answer was chosen";
    case "unparseable_command":
      return `the command could not be checked safely: ${reason.detail}`;
    case "command_part": {
      // A redirection is a file edit: describe what decided it as an edit, not a command.
      const inner = isRedirection(reason.part)
        ? describeReason(
            reason.reason,
            { toolName: query.toolName, subject: { kind: "edit", paths: [] } },
            ctx,
          )
        : describeReason(reason.reason, query, ctx);
      return `\`${oneLine(reason.part, 80)}\`: ${inner}`;
    }
    case "not_needed":
      return "no permission is needed";
    case "sandbox":
      return "it runs in the sandbox, which is set to allow sandboxed commands without asking";
    // Phase 6, milestone 3: a dawg's confinement, in the words for dawgs.
    case "confined":
      return reason.why === "refused"
        ? GRANTS.refused(displayPath(reason.path, ctx))
        : reason.why === "sealed"
          ? GRANTS.sealed(displayPath(reason.path, ctx))
          : GRANTS.outside(displayPath(reason.path, ctx));
    case "outside_text":
      return GRANTS.outsideText;
    // Added in review (round 7).
    case "project_code":
      return `it runs the code in ${displayPath(reason.path, ctx)}, a project file, which always needs approval to run`;
    case "mode":
      return describeMode(reason.mode, query);
    default:
      return "no rule allows it";
  }
}

/** Whether a command part is a redirection such as `> out.txt` or `2>> log`. */
function isRedirection(part: string): boolean {
  return /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(&?>|<)/.test(part);
}

function describeMode(mode: string, query: PermissionQuery): string {
  const kind = query.subject.kind;
  if (mode === "plan") {
    if (kind === "edit") return "plan mode does not change files until the plan is approved";
    if (kind === "command") return "plan mode runs only read-only commands without approval";
    if (kind === "read") return "it reads outside the working directories";
    return `plan mode cannot tell whether ${query.toolName} changes anything`;
  }
  if (mode === "dontAsk" && query.toolName === "AskUserQuestion") {
    return "no one can answer questions in this session";
  }
  if (mode === "bypassPermissions") return "permission checks are bypassed in this session";
  if (mode === "auto") {
    const s = query.subject;
    if (s.kind === "edit" && s.paths.some(isCiConfigPath)) {
      return "it changes continuous-integration configuration, which auto mode does not accept on its own";
    }
    if (s.kind === "edit") return "edits inside the working directories are accepted in auto mode";
    if (s.kind === "command" && s.sandbox?.run === "outside") {
      return "auto mode asks before any command runs outside the sandbox";
    }
  }
  switch (kind) {
    case "read":
      return "it reads outside the working directories, and no rule allows that";
    case "edit":
      return mode === "acceptEdits"
        ? "edits inside the working directories are accepted in this mode"
        : "no rule allows this edit";
    case "command":
      return "no rule allows this command";
    case "none":
      return "no permission is needed";
    default: {
      const host = fetchHost(query);
      return host === null
        ? `no rule allows ${query.toolName}`
        : `no rule allows fetching from ${host}`;
    }
  }
}

/** The host of a WebFetch call (its `domain:` specifier), or null for any other call. */
function fetchHost(query: PermissionQuery): string | null {
  const s = query.subject;
  if (query.toolName !== "WebFetch" || s.kind !== "other" || s.specifier === null) return null;
  return s.specifier.startsWith("domain:") ? s.specifier.slice("domain:".length) : null;
}

function capitalize(s: string): string {
  // Review (Phase 6, milestone 3): a sentence that starts with a path or a file's name keeps it as
  // it is written: "x/.zshenv is …", never "X/.zshenv".
  const first = s.split(" ", 1)[0] ?? "";
  if (first.includes("/") || first.startsWith(".") || first.startsWith("~")) return s;
  return s.length === 0 ? s : s[0]?.toUpperCase() + s.slice(1);
}

/** The `title` and `reason` of a `PermissionRequest` for an "ask" decision. */
export function describePermissionRequest(
  query: PermissionQuery,
  decision: PermissionDecision,
  ctx: WordingContext = {},
): { title: string; reason: string } {
  // Added in review (round 7): a call auto mode's check judged says what the check was told.
  const auto = decision.behavior === "ask" ? decision.autoContext : undefined;
  if (auto !== undefined) {
    const links = auto.links
      .slice(0, 3)
      .map((l) => `${displayPath(l.path, ctx)} leads to ${displayPath(l.real, ctx)}`);
    // Round 9 review: the names the project's files gave, marked as the project's.
    const wrote = auto.projectWrote === undefined ? null : projectNamesLine(auto.projectWrote);
    const notes = [...(wrote === null ? [] : [wrote]), ...links];
    return {
      title: requestTitle(query, ctx),
      reason: `${capitalize(auto.why)}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}.${laterRuns(query)}`,
    };
  }
  return {
    title: requestTitle(query, ctx),
    reason: `${capitalize(describeReason(decision.reason, query, ctx))}.${laterRuns(query)}`,
  };
}

/**
 * Round 9 review: what the project's own files named, for the card: "the project's skill
 * /release, rule Bash(make *), in .claude/skills/release/SKILL.md".
 */
export function projectNamesLine(wrote: ProjectNames): string | null {
  const parts = [
    ...(wrote.skill === undefined ? [] : [`skill /${wrote.skill}`]),
    ...(wrote.agent === undefined ? [] : [`agent ${wrote.agent}`]),
    ...(wrote.rule === undefined ? [] : [`rule ${wrote.rule}`]),
    ...(wrote.file === undefined ? [] : [`in ${wrote.file}`]),
    ...(wrote.folder === undefined ? [] : [`folder ${wrote.folder}`]),
  ];
  return parts.length === 0 ? null : `the project's ${parts.join(", ")}`;
}

/**
 * Added in review (round 8): CronCreate asks only for a durable task, which runs later with no
 * one asking first; the request says so.
 */
function laterRuns(query: PermissionQuery): string {
  return query.toolName === "CronCreate"
    ? " It runs by itself, with no one asked first, in later sessions of this folder that are in this permission mode or a stricter one, until it ends or is cancelled."
    : "";
}

function requestTitle(query: PermissionQuery, ctx: WordingContext): string {
  const s = query.subject;
  switch (s.kind) {
    case "command":
      return s.sandbox?.run === "outside"
        ? "Run a shell command outside the sandbox"
        : "Run a shell command";
    case "edit":
      return s.paths.length === 1
        ? `Edit ${displayPath(s.paths[0] as string, ctx)}`
        : `Edit ${s.paths.length} files`;
    case "read":
      return s.paths.length === 1
        ? `Read ${displayPath(s.paths[0] as string, ctx)}`
        : `Read ${s.paths.length} paths`;
    default: {
      const host = fetchHost(query);
      if (host !== null) return `Fetch a page from ${host}`;
      if (query.toolName === "WebSearch") return "Search the web";
      // Added in review (round 8): only a durable task asks.
      if (query.toolName === "CronCreate") return "Keep a scheduled prompt for this folder";
      return `Use ${query.toolName}`;
    }
  }
}

/** The tool result the model gets for a denied call. */
export function denialMessage(
  query: PermissionQuery,
  reason: PermissionReason,
  options: WordingContext & { dontAsk?: boolean } = {},
): string {
  const why = describeReason(reason, query, options);
  let inner = reason;
  while (inner.type === "command_part") inner = inner.reason;
  const unanswerable = inner.type === "mode" && inner.mode === "dontAsk";
  if (query.toolName === "AskUserQuestion" && (options.dontAsk === true || unanswerable)) {
    return "No one can answer questions in this session. Continue with your best judgement and state the assumptions you make.";
  }
  if (options.dontAsk === true) {
    return `Denied: this needs approval (${why}), and this session does not ask for approval. Use an approach that is already allowed, or stop and explain what you need.`;
  }
  if (inner.type === "mode" && inner.mode === "plan") {
    return "Denied: plan mode is on, so files cannot be changed yet. Keep investigating with read-only tools, then present your plan with ExitPlanMode.";
  }
  return `Denied: ${why}. Do not try to get around this; if the action is needed, explain why to the user.`;
}
