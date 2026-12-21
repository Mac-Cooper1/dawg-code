/**
 * `project.subagents`: every subagent a project's new sessions can start, for Settings →
 * Subagents and `/agents`. Read from the files as they are now (a session keeps the agents it
 * read when it opened), with the built-ins, and with the files that cannot be used or that
 * another definition of the same name replaces, so the page accounts for everything it found.
 *
 * Statuses: a definition whose project file supplies power (tool grants, a looser mode, MCP
 * servers or, from round 4, hooks of its own) is "needs-approval" until the person approves the
 * project's code; the agent still loads, without that power (registry.ts, `agentMode`; ./mcp.ts).
 */
import path from "node:path";
import {
  type AgentDefinition,
  agentHookEvent,
  agentHooksNeedConsent,
  agentInitialPromptNeedsConsent,
  agentServersNeedConsent,
  hookItemName,
  inlineMcpServers,
  isProjectAgentCode,
  loadAgents,
  readAgentSetting,
  runnableAgentHooks,
  toolGrants,
} from "@dawg/compat";
import { type CompatSource, DAWG_FOLDER_CODE, type SubagentDefinition } from "@dawg/protocol";
import { neverRunsForADawg } from "../dawgs/folder-code.ts";
import { agentMemoryDirectory } from "../memory/index.ts";
import type { CodeTrust } from "../trust/index.ts";
import { ownServerNever } from "./mcp.ts";
import { BUILT_IN_AGENTS, FORK_TYPE } from "./registry.ts";

export interface ProjectSubagentsInput {
  homeDir: string;
  /** The engine's data root: the person's agents keep their memory under it. */
  storeRoot: string;
  /** An absolute folder, or null for only the built-ins and the person's own files. */
  projectDir: string | null;
  trust: CodeTrust;
  /** Round 5: the agents of the plugins that are on (../plugins). */
  plugins?: readonly AgentDefinition[];
  /** Phase 6, milestone 20: "Rex’s folder", where the listing is for a dawg's chat. */
  dawgFolder?: string;
}

export interface ProjectSubagents {
  projectDir: string | null;
  agents: SubagentDefinition[];
  folders: { user: string; project: string | null };
  /** Round 5 (review): the agent the `agent` setting names, with its file; null for none. */
  defaultAgent: { name: string; source: CompatSource } | null;
}

/** Where new agent files go: always `.dawg`, never `.claude`. */
export function agentFolders(
  homeDir: string,
  projectDir: string | null,
): { user: string; project: string | null } {
  return {
    user: path.join(homeDir, ".dawg", "agents"),
    project: projectDir === null ? null : path.join(projectDir, ".dawg", "agents"),
  };
}

/** A path for a note: from the home folder with `~`, else in full. */
function shown(file: string, homeDir: string): string {
  const rel = path.relative(path.resolve(homeDir), file);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return `~/${rel.split(path.sep).join("/")}`;
  }
  return file;
}

/**
 * Phase 6, milestone 20: what of an agent file never works in a dawg's chat, approved or not: MCP
 * servers of its own, and from the dawg's folder the hooks that act outside its sandbox.
 */
function neverForADawg(def: AgentDefinition): string[] {
  return [
    ...inlineMcpServers(def).map(({ name }) => ownServerNever(name)),
    ...def.hooks
      .filter(neverRunsForADawg)
      .map((hook) => DAWG_FOLDER_CODE.neverItsHook(hookItemName(hook))),
  ];
}

/** What waits for the project's code to be approved, in words; "" for nothing. */
function pendingPower(def: AgentDefinition, ofDawg: boolean): { what: string; plural: boolean } {
  const parts: { text: string; plural: boolean }[] = [];
  // From the person's home only the servers wait: that file's grants and mode are theirs.
  if (isProjectAgentCode(def)) {
    const grants = toolGrants(def);
    if (grants.length > 0)
      parts.push({ text: `its tool grants (${grants.join(", ")})`, plural: true });
    if (
      def.permissionMode === "acceptEdits" ||
      def.permissionMode === "auto" ||
      def.permissionMode === "bypassPermissions"
    ) {
      parts.push({ text: `its ${def.permissionMode} mode`, plural: false });
    }
  }
  const servers = ofDawg ? [] : inlineMcpServers(def).map((s) => s.name);
  if (servers.length > 0) {
    parts.push({
      text: `its MCP server${servers.length === 1 ? "" : "s"} ${servers.join(", ")}`,
      plural: servers.length > 1,
    });
  }
  // Added (round 4): its hooks, from a project's file or Claude Code's in the home folder.
  const hooks = ofDawg ? def.hooks.filter((hook) => !neverRunsForADawg(hook)) : def.hooks;
  if (agentHooksNeedConsent(def) && hooks.length > 0) {
    parts.push({
      text: hooks.length === 1 ? "its hook" : "its hooks",
      plural: hooks.length > 1,
    });
  }
  // Added (round 5, review): its initialPrompt, a first turn nobody typed.
  if (agentInitialPromptNeedsConsent(def)) {
    parts.push({ text: "its initialPrompt", plural: false });
  }
  return {
    what: parts.map((p) => p.text).join(" and "),
    plural: parts.length > 1 || parts.some((p) => p.plural),
  };
}

/** Whether a definition holds power that waits for the person's approval. */
function needsConsent(def: AgentDefinition): boolean {
  return (
    isProjectAgentCode(def) ||
    agentServersNeedConsent(def) ||
    agentHooksNeedConsent(def) ||
    agentInitialPromptNeedsConsent(def)
  );
}

/** Added (round 4): an agent file's hooks as the page lists them, each as it runs in the agent. */
function hooksOf(def: AgentDefinition): SubagentDefinition["hooks"] {
  return def.hooks.map((hook) => {
    const event = agentHookEvent(hook.event);
    return {
      event,
      matcher: hook.matcher,
      name: hookItemName({ ...hook, event }),
      runs: runnableAgentHooks({ ...def, hooks: [hook] }).length > 0,
    };
  });
}

function fromFile(
  def: AgentDefinition,
  input: ProjectSubagentsInput,
  approved: boolean,
): SubagentDefinition {
  const ofDawg = input.dawgFolder !== undefined;
  const never = ofDawg ? neverForADawg(def) : [];
  const { what, plural } = pendingPower(def, ofDawg);
  // The reader's own sentences about project code: what is said here takes their place.
  const others = (note: string) =>
    !note.startsWith("Project code:") &&
    !note.startsWith("Its MCP server") &&
    !note.startsWith("Its hooks run only");
  const notes = never.length > 0 ? def.notes.filter(others) : [...def.notes];
  let status: SubagentDefinition["status"];
  let overriddenBy: string | null = null;
  if (def.status === "invalid") status = "invalid";
  else if (def.name === FORK_TYPE) {
    status = "invalid";
    notes.push("“fork” names a copy of the conversation, so a file cannot take that name.");
  } else if (def.shadowedBy !== null) {
    status = "overridden";
    overriddenBy = def.shadowedBy;
  } else if (needsConsent(def) && !approved && what !== "") {
    status = "needs-approval";
    const kept = notes.filter(others);
    notes.length = 0;
    notes.push(
      def.source.scope === "user"
        ? `It loads, but ${what} ${plural ? "wait" : "waits"} for your approval: Claude Code's agent files in your home folder run code dawg did not write.`
        : input.dawgFolder !== undefined
          ? `It loads, but ${what} ${plural ? "wait" : "waits"} for you to approve the code in ${input.dawgFolder}.`
          : `It loads, but ${what} ${plural ? "wait" : "waits"} for you to approve the project's code.`,
      ...never,
      ...kept,
    );
  } else {
    notes.unshift(...never);
    status = def.status === "partly-supported" || never.length > 0 ? "partly-supported" : "loaded";
  }
  const memoryDirectory =
    def.memory === null || (def.memory !== "user" && input.projectDir === null)
      ? null
      : agentMemoryDirectory({
          scope: def.memory,
          agentName: def.name,
          storeRoot: input.storeRoot,
          projectDir: input.projectDir ?? input.homeDir,
        });
  return {
    name: def.name,
    description: def.description,
    builtIn: false,
    source: def.source,
    tools: def.tools,
    disallowedTools: def.disallowedTools,
    model: def.model,
    mappedModel: null,
    permissionMode: def.permissionMode,
    readOnly: false,
    maxTurns: def.maxTurns,
    skills: def.skills,
    memory: def.memory,
    memoryDirectory,
    mcpServers: def.mcpServers.map((s) => ({ name: s.name, inline: s.inline !== null })),
    // Round 4: custom agents start in the background unless their file says `background: false`.
    background: def.background !== false,
    isolation: def.isolation,
    status,
    overriddenBy,
    notes,
    hooks: hooksOf(def),
    consent:
      def.status === "invalid" || !needsConsent(def) || what === ""
        ? "not-needed"
        : approved
          ? "approved"
          : "needs-approval",
    effort: def.effort,
    omitClaudeMd: def.omitClaudeMd,
    initialPrompt: def.initialPrompt,
    autoCompactWindow: def.autoCompactWindow,
    color: def.color,
  };
}

/** The listing. Never throws for a file: one that cannot be used is listed as invalid. */
export async function projectSubagents(input: ProjectSubagentsInput): Promise<ProjectSubagents> {
  const set = await loadAgents({
    homeDir: input.homeDir,
    cwd: input.projectDir,
    ...(input.plugins === undefined ? {} : { plugins: input.plugins }),
  }).catch(() => ({
    all: [] as AgentDefinition[],
    active: [] as AgentDefinition[],
  }));
  const files: SubagentDefinition[] = [];
  for (const def of set.all) {
    const approved =
      needsConsent(def) && def.status !== "invalid"
        ? await input.trust.allows(def.source, input.projectDir).catch(() => false)
        : true;
    files.push(fromFile(def, input, approved));
  }
  const used = new Map(
    set.active.filter((def) => def.name !== FORK_TYPE).map((def) => [def.name, def.path]),
  );
  const builtIns: SubagentDefinition[] = BUILT_IN_AGENTS.map((spec) => {
    const by = used.get(spec.name) ?? null;
    return {
      name: spec.name,
      description: spec.description,
      builtIn: true,
      source: null,
      tools: null,
      disallowedTools: [...spec.disallowedTools],
      model: null,
      mappedModel: null,
      permissionMode: spec.permissionMode,
      readOnly: spec.readOnly,
      maxTurns: null,
      skills: [],
      memory: null,
      memoryDirectory: null,
      mcpServers: [],
      background: false,
      isolation: null,
      status: by === null ? "loaded" : "overridden",
      overriddenBy: by,
      notes:
        by === null
          ? []
          : [`Not used: ${shown(by, input.homeDir)} defines “${spec.name}” and takes its place.`],
      hooks: [],
      consent: "not-needed" as const,
      effort: null,
      omitClaudeMd: false,
      initialPrompt: null,
      autoCompactWindow: null,
      color: null,
    };
  });
  // Round 5 (review): so the New session dialog can say which file names the default.
  const setting = await readAgentSetting({ projectDir: input.projectDir, homeDir: input.homeDir })
    .then((read) => read.setting)
    .catch(() => null);
  return {
    projectDir: input.projectDir,
    agents: [...builtIns, ...files],
    folders: agentFolders(input.homeDir, input.projectDir),
    defaultAgent: setting,
  };
}
