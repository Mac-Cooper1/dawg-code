/** Opening the session a run works in: new, `--continue` or `--resume`. */

import { chooseProjectText, choosePromptSet } from "@dawg/engine";
import {
  type Client,
  type DawgChatChoice,
  ErrorCodes,
  type MethodParams,
  RpcError,
  type SessionSnapshot,
} from "@dawg/protocol";
import { AgentsFlagError, readAgentsFlag } from "./agents-flag.ts";
import type { CliOptions } from "./args.ts";
import { EXIT } from "./exit-codes.ts";
import { McpConfigError, readMcpConfigs } from "./mcp-config.ts";

/**
 * Below this, the context window leaves little room to work once dawg's instructions and tool
 * definitions are in it: one large file read can fill what is left.
 */
export const RECOMMENDED_CONTEXT_WINDOW = 32_768;

/**
 * The warning for a context window too small to work in comfortably, or null when it is fine.
 * It quotes the engine's estimate of what every request of the session starts with
 * (`SessionSnapshot.contextPrefix`): every tool the session is offered and its instruction
 * files, not a fixed list.
 */
export function contextWindowWarning(
  snapshot: Pick<SessionSnapshot, "modelInfo" | "contextPrefix" | "promptSet">,
): string | null {
  const contextWindow = snapshot.modelInfo?.contextWindow ?? 0;
  if (contextWindow <= 0 || contextWindow >= RECOMMENDED_CONTEXT_WINDOW) return null;
  const n = (value: number) => value.toLocaleString("en-US");
  const lean = snapshot.promptSet === "lean" ? "That is with the lean prompt set. " : "";
  const load = `${lean}Load the model with a context of ${n(RECOMMENDED_CONTEXT_WINDOW)} tokens or more.`;
  const window = `Warning: the model's context window is ${n(contextWindow)} tokens`;
  const prefix = snapshot.contextPrefix;
  if (prefix === undefined) {
    return `${window}, which leaves little room once dawg's instructions and tool definitions are in it. ${load}`;
  }
  // The instruction part holds the memory prompt as well as any CLAUDE.md, as /context counts it,
  // so the sentence does not split it out.
  const total = prefix.systemPrompt + prefix.instructions + prefix.tools;
  const about = n(Math.max(100, Math.round(total / 100) * 100));
  return total >= contextWindow
    ? `${window}, but every request starts with about ${about} tokens of instructions and tool definitions, more than the window holds. ${load}`
    : `${window}, and every request starts with about ${about} tokens of instructions and tool definitions, which leaves little room to work. ${load}`;
}

/**
 * One line on a session that started with fewer instructions and tools than usual
 * (`SessionSnapshot.promptSet`), and how to have them all; null for the usual start.
 */
export function promptSetNotice(snapshot: Pick<SessionSnapshot, "promptSet">): string | null {
  return snapshot.promptSet === "lean"
    ? "Prompt set: lean (fewer instructions and tools, for a small model). --prompt-set full starts with all of them."
    : null;
}

/**
 * A warning for a `DAWG_PROMPT_SET` in this process's environment that names no set, or null. The
 * engine ignores such a value and goes by the model, so without this line a mistyped name would
 * pass unnoticed. `--prompt-set` settles the set before the environment is looked at, so then
 * there is nothing to warn about.
 */
export function promptSetEnvWarning(
  env: Readonly<Record<string, string | undefined>>,
  option: CliOptions["promptSet"],
): string | null {
  if (option != null) return null;
  const { problem } = choosePromptSet({ option: undefined, environments: [env], profile: "full" });
  return problem === null ? null : `Warning: ${problem}`;
}

/** The same for a `DAWG_PROJECT_TEXT` that names no place, which `--project-text` settles. */
export function projectTextEnvWarning(
  env: Readonly<Record<string, string | undefined>>,
  option: CliOptions["projectText"],
): string | null {
  if (option != null) return null;
  const { problem } = chooseProjectText({
    option: undefined,
    environments: [env],
    profile: "start",
  });
  return problem === null ? null : `Warning: ${problem}`;
}

/** A failure the run reports and exits on. */
export class RunError extends Error {
  override name = "RunError";
  readonly exitCode: number;

  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Errors that are the person's doing (a wrong id, a refused mode) exit as bad usage. */
export function runErrorFrom(error: unknown): RunError {
  if (error instanceof RunError) return error;
  if (error instanceof RpcError) {
    const usage = [
      ErrorCodes.SessionNotFound,
      ErrorCodes.InvalidState,
      ErrorCodes.InvalidParams,
    ].includes(error.code as never);
    return new RunError(usage ? EXIT.usage : EXIT.error, error.message);
  }
  return new RunError(EXIT.error, error instanceof Error ? error.message : String(error));
}

export async function openSession(
  client: Client,
  options: CliOptions,
  cwd: string,
  log: (line: string) => void,
  /** Where a relative `--mcp-config` file is found: the shell's folder. */
  configDir: string = process.cwd(),
): Promise<SessionSnapshot> {
  let mcpServers: Record<string, unknown> | null;
  try {
    mcpServers = await readMcpConfigs(options.mcpConfigs, configDir);
  } catch (error) {
    if (error instanceof McpConfigError) throw new RunError(EXIT.usage, error.message);
    throw error;
  }
  // Round 4: `--agents`, the session's own subagents, for this run (new or resumed), as
  // `--mcp-config` gives its servers.
  let agents: Record<string, Record<string, unknown>> | null;
  try {
    agents = await readAgentsFlag(options.agents, { cwd: configDir, print: options.print });
  } catch (error) {
    if (error instanceof AgentsFlagError) throw new RunError(EXIT.usage, error.message);
    throw error;
  }
  const create = () => {
    const params: MethodParams<"session.create"> = { cwd };
    if (options.permissionMode !== null) params.mode = options.permissionMode;
    if (options.model !== null) params.model = options.model;
    // The person's own servers for this run: they need no approval (Phase 4, MCP).
    if (mcpServers !== null) params.mcpServers = mcpServers;
    if (options.strictMcpConfig) params.strictMcpConfig = true;
    if (agents !== null) params.agents = agents;
    // Round 5: the agent the session runs as. Its initialPrompt goes before a prompt given now
    // (always one with -p); without one, the engine sends it as the first turn on its own.
    if (options.agent !== null) params.agent = options.agent;
    // Round 7 follow-up: `--json-schema` (with -p): every turn owes an answer in that shape.
    if (options.jsonSchema !== null) {
      params.outputFormat = { type: "json_schema", schema: options.jsonSchema };
    }
    if (options.print || (options.prompt !== null && options.prompt.trim() !== "")) {
      params.promptFollows = true;
    }
    return client.request("session.create", params);
  };
  // Round 4: `--mcp-config` and `--strict-mcp-config` apply to a resumed session too, for this
  // run only, as they do to a new one.
  const resume = (sessionId: string) => {
    const params: MethodParams<"session.resume"> = { sessionId };
    if (mcpServers !== null) params.mcpServers = mcpServers;
    if (options.strictMcpConfig) params.strictMcpConfig = true;
    if (agents !== null) params.agents = agents;
    if (options.jsonSchema !== null) {
      params.outputFormat = { type: "json_schema", schema: options.jsonSchema };
    }
    return client.request("session.resume", params);
  };
  let snapshot: SessionSnapshot;
  let resumed = false;
  if (options.resume !== null) {
    snapshot = await resume(options.resume);
    resumed = true;
  } else if (options.continue) {
    const { sessions } = await client.request("session.list", { projectDir: cwd, limit: 1 });
    const latest = sessions[0];
    if (latest === undefined) {
      log(`No earlier session in ${cwd}; starting a new one.`);
      snapshot = await create();
    } else {
      snapshot = await resume(latest.id);
      resumed = true;
    }
  } else {
    snapshot = await create();
  }
  const id = snapshot.session.id;
  if (resumed) {
    if (options.model !== null && options.model !== snapshot.session.model) {
      await client.request("session.setModel", { sessionId: id, model: options.model });
    }
    if (options.permissionMode !== null && options.permissionMode !== snapshot.session.mode) {
      await client.request("session.setMode", { sessionId: id, mode: options.permissionMode });
    }
  }
  // After any model change, since a new model can offer different levels. Set through the
  // session rather than at creation, so a level the model lacks is refused with the levels it
  // does offer instead of being dropped.
  if (options.effort !== null && options.effort !== snapshot.session.effort) {
    const { effort } = await client.request("session.setEffort", {
      sessionId: id,
      effort: options.effort,
    });
    snapshot = { ...snapshot, session: { ...snapshot.session, effort } };
  }
  const warning = contextWindowWarning(snapshot);
  if (warning !== null) log(warning);
  for (const ignored of [
    promptSetEnvWarning(process.env, options.promptSet),
    projectTextEnvWarning(process.env, options.projectText),
  ]) {
    if (ignored !== null) log(ignored);
  }
  return snapshot;
}

/** Phase 6 (./dawgs-chat.ts): which chat an interactive run is in, in place of a session of its own. */
export interface Talk {
  dawgId: string;
  chat: DawgChatChoice;
}

/** Phase 6: opens the chat, as `openSession` opens a session. */
export async function openChat(
  client: Client,
  options: CliOptions,
  { dawgId, chat }: Talk,
  log: (line: string) => void,
): Promise<SessionSnapshot> {
  let snapshot = await client.request("dawg.openChat", { dawgId, chat });
  if (options.effort !== null && options.effort !== snapshot.session.effort) {
    const { effort } = await client.request("session.setEffort", {
      sessionId: snapshot.session.id,
      effort: options.effort,
    });
    snapshot = { ...snapshot, session: { ...snapshot.session, effort } };
  }
  const warning = contextWindowWarning(snapshot);
  if (warning !== null) log(warning);
  return snapshot;
}
