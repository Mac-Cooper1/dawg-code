/**
 * Added (round 8): what the query's control methods report, from the engine's own answers:
 * MCP servers' status, the models the endpoint offers, and the agents a session can start.
 */
import type { McpServerInfo, SubagentDefinition } from "@dawg/protocol";
import { EFFORT_LEVELS } from "./options.ts";
import type {
  AgentDefinition,
  AgentInfo,
  EffortLevel,
  McpServerStatus,
  ModelInfo,
} from "./types.ts";

/** One of the engine's MCP servers as the Agent SDK's status. */
export function mcpStatus(server: McpServerInfo): McpServerStatus {
  const status: McpServerStatus["status"] =
    server.state === "connected"
      ? "connected"
      : server.state === "failed"
        ? "failed"
        : server.state === "needs-sign-in"
          ? "needs-auth"
          : server.state === "off"
            ? "disabled"
            : // starting, needs-approval: not running yet.
              "pending";
  return {
    name: server.name,
    status,
    ...(server.reason === null || status === "connected" ? {} : { error: server.reason }),
    scope: server.scope,
    tools: server.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description === "" ? {} : { description: tool.description }),
    })),
  };
}

/** A model the endpoint lists, as the engine process reports it. */
export interface ListedModel {
  id: string;
  contextWindow: number;
  vision: boolean;
}

/**
 * The endpoint's models. Effort levels are known for the session's model alone (its template
 * says), so the others leave them out.
 */
export function modelInfos(
  listed: readonly ListedModel[],
  current: { id: string; effortLevels: readonly string[] } | null,
): ModelInfo[] {
  const models = [...listed];
  if (current !== null && current.id !== "" && !models.some((m) => m.id === current.id)) {
    models.unshift({ id: current.id, contextWindow: 0, vision: false });
  }
  return models.map((model) => {
    const description = [
      model.contextWindow > 0
        ? `${model.contextWindow.toLocaleString("en-US")}-token context`
        : null,
      model.vision ? "reads images" : null,
    ]
      .filter((part) => part !== null)
      .join(", ");
    const info: ModelInfo = {
      value: model.id,
      displayName: model.id,
      description,
      supportsAdaptiveThinking: false,
      supportsFastMode: false,
      supportsAutoMode: true,
    };
    if (current !== null && current.id === model.id) {
      const levels = EFFORT_LEVELS.filter((level) => current.effortLevels.includes(level));
      info.supportsEffort = levels.length > 0;
      if (levels.length > 0) info.supportedEffortLevels = levels as EffortLevel[];
    }
    return info;
  });
}

/** The agents a session can start: the query's own `agents`, then the files' and built-ins. */
export function agentInfos(
  own: Readonly<Record<string, AgentDefinition>> | undefined,
  defined: readonly SubagentDefinition[],
): AgentInfo[] {
  const out: AgentInfo[] = [];
  const seen = new Set<string>();
  for (const [name, agent] of Object.entries(own ?? {})) {
    seen.add(name);
    out.push({
      name,
      description: agent.description,
      ...(agent.model === undefined ? {} : { model: agent.model }),
    });
  }
  for (const agent of defined) {
    if (seen.has(agent.name)) continue;
    if (agent.status !== "loaded" && agent.status !== "partly-supported") continue;
    seen.add(agent.name);
    out.push({
      name: agent.name,
      description: agent.description,
      ...(agent.model === null ? {} : { model: agent.model }),
    });
  }
  return out;
}
