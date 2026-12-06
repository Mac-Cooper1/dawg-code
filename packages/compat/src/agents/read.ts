/**
 * One subagent file into a definition: its front matter as Claude Code documents it
 * (code.claude.com/docs/en/sub-agents, "Supported frontmatter fields"), and a note for every
 * field dawg ignores, maps or runs differently (principle 2).
 *
 * Claude Code skips a file without a `name`, with front matter that is not valid YAML, or with a
 * name but no description; here such a file is `invalid`, with why.
 */
import type { CompatSource, PermissionMode } from "@dawg/protocol";
import { type HookDefinition, parseHooksValue } from "../hooks/read.ts";
import { hookItemName, hookSupport } from "../hooks/support.ts";
import { readFrontMatter } from "../report/files.ts";
import { booleanField, listField, textField } from "../skills/frontmatter.ts";
import type {
  AgentColor,
  AgentDefinition,
  AgentEffort,
  AgentMcpServer,
  AgentMemoryScope,
} from "./types.ts";

/** Every field the documentation lists. */
export const AGENT_KEYS = [
  "name",
  "description",
  "tools",
  "disallowedTools",
  "model",
  "permissionMode",
  "maxTurns",
  "autoCompactWindow",
  "skills",
  "mcpServers",
  "hooks",
  "memory",
  "background",
  "omitClaudeMd",
  "effort",
  "isolation",
  "color",
  "initialPrompt",
  "experimental",
] as const;

const KNOWN_KEYS: ReadonlySet<string> = new Set(AGENT_KEYS);

/** Added (round 4): the documented effort levels, lowest first. */
export const AGENT_EFFORTS: readonly AgentEffort[] = ["low", "medium", "high", "xhigh", "max"];

/** Added (round 4): the documented display colours. */
export const AGENT_COLORS: readonly AgentColor[] = [
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
];

/** Added (round 4): the smallest `autoCompactWindow` the docs accept, in tokens. */
export const MIN_AUTO_COMPACT_WINDOW = 100_000;

/**
 * Added (round 4): the events an agent file's hooks run on while it works as a subagent. The docs
 * list PreToolUse, PostToolUse and Stop (run as SubagentStop when the agent finishes) as the usual
 * ones; the other tool events of the agent's own calls fire too, as settings hooks do inside a
 * subagent. Round 5 adds the rest of what happens inside an agent's own run: its batches of calls,
 * its compactions, a request that fails on the model's server, a skill's inline shell, and the
 * instruction files it loads. Other events happen to the session as a whole (or in the parent, as
 * its prompts do), so hooks on them are noted and not run in a subagent; they all run when the
 * agent is the main session (`mainSessionAgentHooks`).
 */
export const AGENT_HOOK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Stop",
  // Added (round 5).
  "PostToolBatch",
  "PreCompact",
  "PostCompact",
  "StopFailure",
  "PreSkillShellCommand",
  "InstructionsLoaded",
]);

/**
 * Added (round 5): why an agent file's hook on an event outside `AGENT_HOOK_EVENTS` does not run
 * while the agent works as a subagent. Each still runs when the agent is the main session.
 */
export function subagentHookGap(event: string): string {
  switch (event) {
    case "SubagentStop":
      return "an agent file's own end is its Stop hook, which runs as SubagentStop; SubagentStop itself fires in the parent's settings";
    case "SubagentStart":
      return "it fires in the parent session before the agent starts, so the agent's own hooks are not in force yet";
    case "Notification":
    case "Elicitation":
    case "ElicitationResult":
      return "the agent's prompts and forms are shown in the parent session, whose hooks run on them";
    case "UserPromptSubmit":
    case "UserPromptExpansion":
      return "an agent's task is not a prompt the person submits";
    default:
      return "it happens to the session as a whole, not inside an agent's run";
  }
}

/** The event an agent file's hook runs as: `Stop` becomes SubagentStop, as documented. */
export function agentHookEvent(event: string): string {
  return event === "Stop" ? "SubagentStop" : event;
}

/**
 * The hooks of an agent file that run, each as the event it runs on (Stop as SubagentStop): those
 * on the events above whose handler dawg can run there.
 */
export function runnableAgentHooks(def: Pick<AgentDefinition, "hooks">): HookDefinition[] {
  return (def.hooks ?? []).flatMap((hook) => {
    if (!AGENT_HOOK_EVENTS.has(hook.event)) return [];
    const runs = { ...hook, event: agentHookEvent(hook.event) };
    // An agent hook on a tool event would need the subagent to start an agent of its own.
    if (hook.handler.type === "agent" && runs.event !== "SubagentStop") return [];
    return hookSupport(runs).status === "not-supported" ? [] : [runs];
  });
}

/**
 * Added (round 5): the hooks of an agent file that run when the agent is the main session
 * (`--agent`, the `agent` setting). As documented, they run alongside the settings' hooks, on
 * every event the session fires; dawg keeps `Stop` as Stop there, since the session's own end is
 * a Stop, not a SubagentStop (the docs convert it only for a subagent).
 */
export function mainSessionAgentHooks(def: Pick<AgentDefinition, "hooks">): HookDefinition[] {
  return (def.hooks ?? []).filter((hook) => hookSupport(hook).status !== "not-supported");
}

/** The names of dawg's built-in agents; a file with one of these names takes its place. */
export const BUILT_IN_AGENT_NAMES: readonly string[] = ["Explore", "Plan", "general-purpose"];

/** Documented: a name may be up to 256 characters, may not start with "-" or hold ":". */
export function refusedAgentName(name: string): string | null {
  if (name.length > 256) return "The name is longer than 256 characters";
  if (name.startsWith("-")) return `The name “${name}” starts with “-”`;
  if (name.includes(":")) return `The name “${name}” has a “:”, which names plugin agents`;
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return `The name “${name}” has an invisible character`;
  return null;
}

/** Scopes whose files the project supplies. */
const PROJECT_SCOPES: ReadonlySet<CompatSource["scope"]> = new Set(["project", "local", "nested"]);

/** Modes looser than asking first: from a project file they are project-supplied power. */
const LOOSE_MODES: ReadonlySet<PermissionMode> = new Set(["acceptEdits", "bypassPermissions"]);

/** A `tools` entry written as a permission rule, `Tool(specifier)`. */
const RULE_ENTRY = /^([A-Za-z_][\w-]*)\((.*)\)$/s;

/** The tool an entry of `tools` or `disallowedTools` names: "Bash" for `Bash(npm test *)`. */
export function toolNameOf(entry: string): string {
  const match = RULE_ENTRY.exec(entry.trim());
  return match?.[1] ?? entry.trim();
}

/**
 * The entries of `tools` that are granted as allow rules while the agent runs: those written
 * with a specifier, apart from `Agent(...)`, which only says which agents it may start.
 */
export function toolGrants(def: Pick<AgentDefinition, "tools">): string[] {
  return (def.tools ?? []).filter((entry) => {
    const match = RULE_ENTRY.exec(entry.trim());
    return match !== null && match[1] !== "Agent";
  });
}

/** The `mcpServers` entries that define a server of the agent's own (which runs a program or connects somewhere). */
export function inlineMcpServers(
  def: Pick<AgentDefinition, "mcpServers">,
): (AgentMcpServer & { inline: Readonly<Record<string, unknown>> })[] {
  return (def.mcpServers ?? []).filter(
    (entry): entry is AgentMcpServer & { inline: Readonly<Record<string, unknown>> } =>
      entry.inline !== null,
  );
}

/**
 * Whether a definition is power the project supplies (spec, principle 3): a project file that
 * grants its agent tools (`tools` entries with a specifier), sets a mode looser than asking
 * first, defines MCP servers of its own (each runs a program or connects to an address), or
 * (added in round 4) has hooks, which run commands. Its grants, its mode, its servers and its
 * hooks apply only once the person has approved the project's code; until then the agent runs
 * with the parent's mode and rules, without those servers and without its hooks, which is still
 * safe (as documented, the agent runs and its hooks are skipped). The prompt itself is text, not
 * code, and loads either way.
 *
 * Round 5 (review): an `initialPrompt` counts too. Run as the main session, it is the session's
 * first turn, which no person typed, so a project's waits for approval like its code.
 */
export function isProjectAgentCode(
  def: Pick<AgentDefinition, "source" | "tools" | "permissionMode"> &
    Partial<Pick<AgentDefinition, "mcpServers" | "hooks" | "initialPrompt">>,
): boolean {
  if (!PROJECT_SCOPES.has(def.source.scope)) return false;
  const loose = def.permissionMode !== null && LOOSE_MODES.has(def.permissionMode);
  return (
    loose ||
    toolGrants(def).length > 0 ||
    inlineMcpServers({ mcpServers: def.mcpServers ?? [] }).length > 0 ||
    (def.hooks ?? []).length > 0 ||
    hasInitialPrompt(def)
  );
}

/**
 * Whether a definition has an `initialPrompt` with something in it. A plugin's agent never has
 * one that runs (its `initialPrompt` is ignored, as documented).
 */
function hasInitialPrompt(
  def: Partial<Pick<AgentDefinition, "initialPrompt" | "source">>,
): boolean {
  return def.source?.plugin === undefined && (def.initialPrompt ?? "").trim() !== "";
}

/**
 * Added (round 4): whether a definition is the person's own, whose code runs without asking: a
 * file in `~/.dawg/agents`, or one given for the session (`--agents`, scope "flags").
 */
function isOwnDefinition(def: Pick<AgentDefinition, "source">): boolean {
  return (
    (def.source.scope === "user" && def.source.origin === "dawg") || def.source.scope === "flags"
  );
}

/**
 * Whether an agent file's own MCP servers wait for the person's approval before they start:
 * those of every file but the person's own dawg ones (`~/.dawg/agents`). A project's are project
 * code; those in Claude Code's agent files in the home folder (`~/.claude/agents`) run code dawg
 * did not write, so, like Claude Code's user hooks, they are approved once for every project.
 * That file's tool grants and mode stay the person's own.
 */
export function agentServersNeedConsent(
  def: Pick<AgentDefinition, "source" | "mcpServers">,
): boolean {
  return !isOwnDefinition(def) && inlineMcpServers(def).length > 0;
}

/**
 * Added (round 4): whether an agent file's hooks wait for the person's approval before they run,
 * on the same terms as its servers: a project's file's are project code; those in Claude Code's
 * agent files in the home folder need the approval given once, as Claude Code's user hooks do.
 * The person's own `~/.dawg/agents` and the session's `--agents` need none (the docs exempt
 * user-level and `--agents` definitions from the trust dialog).
 */
export function agentHooksNeedConsent(def: Pick<AgentDefinition, "source" | "hooks">): boolean {
  return !isOwnDefinition(def) && (def.hooks ?? []).length > 0;
}

/**
 * Added (round 5, review): whether an agent's `initialPrompt` waits for the person's approval
 * before a session run as the agent submits it, on the same terms as its hooks: a project's file,
 * or Claude Code's in the home folder. The person's own `~/.dawg/agents` and `--agents` need none.
 */
export function agentInitialPromptNeedsConsent(
  def: Pick<AgentDefinition, "source"> & Partial<Pick<AgentDefinition, "initialPrompt">>,
): boolean {
  return !isOwnDefinition(def) && hasInitialPrompt(def);
}

const MEMORY_SCOPES: ReadonlySet<string> = new Set<AgentMemoryScope>(["user", "project", "local"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * `mcpServers` as documented: a list whose entries are a configured server's name or a
 * one-key map from a name to a full server definition. A map of names to definitions is read
 * the same way. Anything else is noted and left out.
 */
function readMcpServers(value: unknown, notes: Notes): AgentMcpServer[] {
  const out: AgentMcpServer[] = [];
  const taken = new Set<string>();
  const add = (name: string, inline: Record<string, unknown> | null) => {
    const trimmed = name.trim();
    if (trimmed === "" || taken.has(trimmed)) {
      if (trimmed !== "")
        notes.add(`mcpServers names “${trimmed}” twice; the first is used.`, true);
      return;
    }
    taken.add(trimmed);
    out.push({ name: trimmed, inline });
  };
  const entry = (name: string, config: unknown) => {
    if (isPlainObject(config)) add(name, config);
    else
      notes.add(
        `The mcpServers entry “${name}” is not a server definition, so it is ignored.`,
        true,
      );
  };
  if (value === null || value === undefined) return out;
  if (typeof value === "string") {
    for (const name of value.split(/[\s,]+/)) if (name !== "") add(name, null);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") add(item, null);
      else if (isPlainObject(item) && Object.keys(item).length === 1) {
        const [name, config] = Object.entries(item)[0] as [string, unknown];
        entry(name, config);
      } else {
        notes.add(
          "An mcpServers entry is neither a server's name nor a definition, so it is ignored.",
          true,
        );
      }
    }
    return out;
  }
  if (isPlainObject(value)) {
    for (const [name, config] of Object.entries(value)) entry(name, config);
    return out;
  }
  notes.add("mcpServers is not a list of servers, so it is ignored.", true);
  return out;
}

class Notes {
  readonly list: string[] = [];
  partial = false;
  add(text: string, partial: boolean): void {
    this.list.push(text);
    if (partial) this.partial = true;
  }
}

/**
 * Added (round 4): `hooks` in the settings files' shape (docs: "Hooks in subagent frontmatter"),
 * read by the hooks reader with the agent file as their source. Each hook dawg will not run is
 * named, once per reason: a bad entry, an event that never happens inside a subagent, or a
 * handler that cannot run on its event.
 */
function readAgentHooks(value: unknown, source: CompatSource, notes: Notes): HookDefinition[] {
  if (value === null || value === undefined) return [];
  const parsed = parseHooksValue(value, source);
  for (const problem of parsed.problems) {
    notes.add(`${problem.key ?? "hooks"}: ${problem.message} That hook does not run.`, true);
  }
  const said = new Set<string>();
  const once = (text: string) => {
    if (said.has(text)) return;
    said.add(text);
    notes.add(text, true);
  };
  for (const hook of parsed.hooks) {
    if (!AGENT_HOOK_EVENTS.has(hook.event)) {
      const support = hookSupport(hook);
      once(
        support.status === "not-supported"
          ? `${hookItemName(hook)}: ${support.notes.join(" ")}`
          : `${hook.event} hooks in an agent file do not run while it works as a subagent: ${subagentHookGap(hook.event)}. They run when it is the main session (--agent).`,
      );
      continue;
    }
    const runs = { ...hook, event: agentHookEvent(hook.event) };
    if (hook.handler.type === "agent" && runs.event !== "SubagentStop") {
      once(
        `${hookItemName(hook)}: an agent hook cannot run inside a subagent, which starts no agents of its own.`,
      );
      continue;
    }
    const support = hookSupport(runs);
    if (support.status !== "loaded") {
      for (const note of support.notes) once(`${hookItemName(hook)}: ${note}`);
    }
  }
  if (parsed.hooks.some((hook) => hook.event === "Stop")) {
    notes.add("Its Stop hooks run as SubagentStop, when the agent finishes, as documented.", false);
  }
  return parsed.hooks;
}

const MODES: Readonly<Record<string, PermissionMode>> = {
  default: "default",
  manual: "default",
  acceptedits: "acceptEdits",
  plan: "plan",
  dontask: "dontAsk",
  bypasspermissions: "bypassPermissions",
};

/** Reads one file. Never throws: a file that cannot be used comes back `invalid`, with why. */
export async function readAgentFile(path: string, source: CompatSource): Promise<AgentDefinition> {
  const base = emptyAgent(path, source);
  const read = await readFrontMatter(path);
  if (read.kind === "missing") {
    return { ...base, status: "invalid", notes: ["The file could not be read."] };
  }
  if (read.kind === "invalid") return { ...base, status: "invalid", notes: [read.message] };
  return defineAgent(base, read.fields, read.body);
}

/** A definition with nothing set, named after its file. */
export function emptyAgent(path: string, source: CompatSource): AgentDefinition {
  const file = path.split(/[\\/]/).pop() ?? path;
  return {
    name: file.replace(/\.md$/, ""),
    description: "",
    tools: null,
    disallowedTools: [],
    model: null,
    permissionMode: null,
    maxTurns: null,
    skills: [],
    background: null,
    isolation: null,
    memory: null,
    mcpServers: [],
    hooks: [],
    effort: null,
    omitClaudeMd: false,
    initialPrompt: null,
    autoCompactWindow: null,
    color: null,
    prompt: "",
    path,
    source,
    status: "loaded",
    notes: [],
    shadowedBy: null,
  };
}

/** The definition front matter and a body make, on top of what the file's place says. */
export function defineAgent(
  base: AgentDefinition,
  fields: Record<string, unknown> | null,
  body: string,
): AgentDefinition {
  const name = fields === null ? null : textField(fields, "name");
  const description = fields === null ? null : textField(fields, "description");
  if (fields === null || name === null || description === null) {
    const missing = [name === null && "a name", description === null && "a description"]
      .filter((part): part is string => typeof part === "string")
      .join(" and ");
    return {
      ...base,
      name: name ?? base.name,
      status: "invalid",
      notes: [`Needs ${missing} in its front matter, as Claude Code requires.`],
    };
  }
  const refused = refusedAgentName(name);
  if (refused !== null) {
    return { ...base, name, status: "invalid", notes: [`${refused}, so it does not load.`] };
  }

  const notes = new Notes();
  for (const key of Object.keys(fields)) {
    if (!KNOWN_KEYS.has(key)) notes.add(`Unknown field “${key}” is ignored.`, false);
  }
  if (BUILT_IN_AGENT_NAMES.includes(name)) {
    notes.add(`Takes the place of dawg's built-in ${name} agent.`, false);
  }

  const tools = "tools" in fields ? listField(fields, "tools") : null;
  const agentEntries = (tools ?? []).filter((entry) => toolNameOf(entry) === "Agent");
  if (agentEntries.length > 0) {
    notes.add(
      "Agent in tools applies only when it runs as the main session (--agent), where it says which agents it may start; a subagent starts no agents of its own, as documented.",
      false,
    );
  }

  const rawModel = textField(fields, "model");
  const modelInherit = rawModel !== null && rawModel.toLowerCase() === "inherit";
  const model = rawModel === null || modelInherit ? null : rawModel;
  if (model !== null) {
    notes.add(
      `model “${model}” is mapped to the session's model: model names are mapped, not obeyed.`,
      false,
    );
  }

  let permissionMode: PermissionMode | null = null;
  const rawMode = textField(fields, "permissionMode");
  if (rawMode !== null) {
    permissionMode = MODES[rawMode.toLowerCase()] ?? null;
    if (permissionMode === null) {
      notes.add(
        rawMode.toLowerCase() === "auto"
          ? "permissionMode auto is not available in dawg, so the parent's mode applies."
          : `permissionMode “${rawMode}” is not a documented mode, so the parent's mode applies.`,
        true,
      );
    }
  }

  let maxTurns: number | null = null;
  if ("maxTurns" in fields) {
    const value = Number(fields.maxTurns);
    if (Number.isInteger(value) && value > 0) maxTurns = value;
    else notes.add("maxTurns is not a positive whole number, so it is ignored.", true);
  }

  const background = booleanField(fields, "background");
  if (background === undefined) {
    notes.add("background is not true or false, so the default applies.", true);
  }

  let isolation: "worktree" | null = null;
  const rawIsolation = textField(fields, "isolation");
  if (rawIsolation !== null) {
    if (rawIsolation.toLowerCase() === "worktree") isolation = "worktree";
    else
      notes.add(`isolation “${rawIsolation}” is not a documented value, so it is ignored.`, true);
  }

  let memory: AgentMemoryScope | null = null;
  const rawMemory = textField(fields, "memory");
  if (rawMemory !== null) {
    const scope = rawMemory.toLowerCase();
    if (MEMORY_SCOPES.has(scope)) memory = scope as AgentMemoryScope;
    else notes.add(`memory “${rawMemory}” is not user, project or local, so it is ignored.`, true);
  }

  const mcpServers = "mcpServers" in fields ? readMcpServers(fields.mcpServers, notes) : [];

  const hooks = "hooks" in fields ? readAgentHooks(fields.hooks, base.source, notes) : [];

  let effort: AgentEffort | null = null;
  const rawEffort = textField(fields, "effort");
  if (rawEffort !== null) {
    const level = rawEffort.toLowerCase() as AgentEffort;
    if (AGENT_EFFORTS.includes(level)) effort = level;
    else {
      notes.add(
        `effort “${rawEffort}” is not low, medium, high, xhigh or max, so the session's effort applies.`,
        true,
      );
    }
  }

  const omitClaudeMd = booleanField(fields, "omitClaudeMd");
  if (omitClaudeMd === undefined) {
    notes.add("omitClaudeMd is not true or false, so the instruction files load.", true);
  }

  const initialPrompt = textField(fields, "initialPrompt");
  if (initialPrompt !== null) {
    notes.add(
      "initialPrompt applies only when an agent runs as the main session (--agent or the agent setting), as its first turn; as a subagent it is not used, as documented.",
      false,
    );
  }

  let autoCompactWindow: number | null = null;
  if ("autoCompactWindow" in fields && fields.autoCompactWindow !== null) {
    const raw = fields.autoCompactWindow;
    const value =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && /^\d+$/.test(raw.trim())
          ? Number(raw.trim())
          : Number.NaN;
    if (Number.isSafeInteger(value) && value >= MIN_AUTO_COMPACT_WINDOW) autoCompactWindow = value;
    else {
      notes.add(
        `autoCompactWindow ${JSON.stringify(raw)} is not a whole number of tokens of at least 100000 (write 200000, not 200k), so it is ignored, as documented.`,
        true,
      );
    }
  }

  let color: AgentColor | null = null;
  const rawColor = textField(fields, "color");
  if (rawColor !== null) {
    const name = rawColor.toLowerCase() as AgentColor;
    if (AGENT_COLORS.includes(name)) color = name;
    else {
      notes.add(
        `color “${rawColor}” is not one of ${AGENT_COLORS.join(", ")}, so it is not shown.`,
        true,
      );
    }
  }

  if ("experimental" in fields) notes.add("experimental settings are ignored.", true);

  const def: AgentDefinition = {
    ...base,
    name,
    description,
    tools,
    disallowedTools: listField(fields, "disallowedTools"),
    model,
    ...(modelInherit ? { modelInherit: true } : {}),
    permissionMode,
    maxTurns,
    skills: listField(fields, "skills"),
    background: background ?? null,
    isolation,
    memory,
    mcpServers,
    hooks,
    effort,
    omitClaudeMd: omitClaudeMd === true,
    initialPrompt,
    autoCompactWindow,
    color,
    prompt: body.trim(),
  };
  if (isProjectAgentCode(def)) {
    const servers = inlineMcpServers(def).map((entry) => entry.name);
    const what = [
      toolGrants(def).length > 0 ? "tool grants" : "",
      def.permissionMode !== null && LOOSE_MODES.has(def.permissionMode)
        ? `permissionMode ${def.permissionMode}`
        : "",
      servers.length === 0
        ? ""
        : `MCP server${servers.length === 1 ? "" : "s"} ${servers.join(", ")}`,
      def.hooks.length === 0 ? "" : "hooks",
      // Round 5 (review): a first turn nobody typed.
      hasInitialPrompt(def) ? "initialPrompt" : "",
    ]
      .filter((part) => part !== "")
      .join(" and ");
    notes.add(
      `Project code: its ${what} take effect only once you approve the project's code.`,
      false,
    );
  } else if (agentServersNeedConsent(def) || agentHooksNeedConsent(def)) {
    const servers = inlineMcpServers(def).map((entry) => entry.name);
    const named = `MCP server${servers.length === 1 ? "" : "s"} ${servers.join(", ")}`;
    const what =
      def.hooks.length === 0
        ? `${named} start${servers.length === 1 ? "s" : ""} only once you approve ${servers.length === 1 ? "it" : "them"}`
        : servers.length === 0
          ? "hooks run only once you approve them"
          : `${named} and its hooks run only once you approve them`;
    notes.add(
      `Its ${what}: Claude Code's agent files in your home folder run code dawg did not write.`,
      false,
    );
  }
  // Round 5 (review): Claude Code's agent files in the home folder wait for approval of their
  // initialPrompt too (a project's are covered by its project-code note above).
  if (!isProjectAgentCode(def) && agentInitialPromptNeedsConsent(def)) {
    notes.add(
      "Its initialPrompt starts a session run as this agent only once you approve it: Claude Code's agent files in your home folder run code dawg did not write.",
      false,
    );
  }
  return { ...def, status: notes.partial ? "partly-supported" : "loaded", notes: notes.list };
}
