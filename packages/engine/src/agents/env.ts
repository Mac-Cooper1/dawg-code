/**
 * Added (Phase 4, round 5): the environment variables that choose the model and effort of
 * subagents, and the effort of every request, as Claude Code documents them
 * (code.claude.com/docs/en/env-vars, and "Choose a model" and "Choose an effort level" in
 * code.claude.com/docs/en/sub-agents):
 *
 * - `CLAUDE_CODE_SUBAGENT_MODEL`: the model of a subagent that is not given one another way. The
 *   `Agent` call's `model` comes first, then the definition's `model` (`inherit` included), then
 *   this, then the main conversation's model. `inherit` is the same as leaving it unset.
 * - `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`: this model (or the main conversation's, when the first
 *   is unset) wins over the call's and the definition's.
 * - `CLAUDE_CODE_EFFORT_LEVEL`: `low` to `max` sets the effort of every request, the main
 *   conversation's and every agent's, over `--effort`, `/effort`, the settings and any agent's own;
 *   `auto` or `unset` sends no effort level, so the model uses its default.
 * - `CLAUDE_CODE_SUBAGENT_EFFORT`: the effort of a subagent (not a fork) that has none from the
 *   variable above, its call or its definition.
 *
 * They are read from the engine's environment with the settings files' `env` laid over it, as
 * Claude Code applies a settings file's `env` to itself. Model names are mapped, not obeyed (spec,
 * principle 4): whatever these variables name, an agent runs on the session's model, and what was
 * asked is said in a note. Effort levels are mapped onto the levels the model has.
 */

/** The documented effort levels, lowest first. */
const LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

export const SUBAGENT_MODEL_VARIABLE = "CLAUDE_CODE_SUBAGENT_MODEL";
export const SUBAGENT_MODEL_FORCE_VARIABLE = "CLAUDE_CODE_SUBAGENT_MODEL_FORCE";
export const EFFORT_LEVEL_VARIABLE = "CLAUDE_CODE_EFFORT_LEVEL";
export const SUBAGENT_EFFORT_VARIABLE = "CLAUDE_CODE_SUBAGENT_EFFORT";

/** Every variable this module reads, for the settings reader and the report. */
export const AGENT_ENV_VARIABLES: readonly string[] = [
  SUBAGENT_MODEL_VARIABLE,
  SUBAGENT_MODEL_FORCE_VARIABLE,
  EFFORT_LEVEL_VARIABLE,
  SUBAGENT_EFFORT_VARIABLE,
];

export interface AgentEnvironment {
  /** `CLAUDE_CODE_SUBAGENT_MODEL` as written; null when unset, empty or `inherit`. */
  subagentModel: string | null;
  /** `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` is `1`. */
  forceSubagentModel: boolean;
  /**
   * `CLAUDE_CODE_EFFORT_LEVEL`: a documented level, `"none"` for `auto` or `unset` (no effort is
   * sent), or null when it is not set or not one of those.
   */
  effortLevel: string | null;
  /** `CLAUDE_CODE_SUBAGENT_EFFORT`: a documented level, or null. */
  subagentEffort: string | null;
  /** Sentences for people, one per value that is not used and why. */
  problems: string[];
}

function value(env: Readonly<Record<string, string | undefined>>, name: string): string | null {
  const raw = env[name];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

/** Reads the variables from an environment. Never throws: a value it cannot use is a problem. */
export function readAgentEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): AgentEnvironment {
  const problems: string[] = [];
  const model = value(env, SUBAGENT_MODEL_VARIABLE);
  const force = value(env, SUBAGENT_MODEL_FORCE_VARIABLE);
  if (force !== null && force !== "1" && force !== "0") {
    problems.push(`${SUBAGENT_MODEL_FORCE_VARIABLE} is “${force}”, not 1, so it is not on.`);
  }

  let effortLevel: string | null = null;
  const effort = value(env, EFFORT_LEVEL_VARIABLE);
  if (effort !== null) {
    const level = effort.toLowerCase();
    if (LEVELS.includes(level)) effortLevel = level;
    else if (level === "auto" || level === "unset") effortLevel = "none";
    else {
      problems.push(
        `${EFFORT_LEVEL_VARIABLE} is “${effort}”, not low, medium, high, xhigh, max, auto or unset, so it is ignored.`,
      );
    }
  }

  let subagentEffort: string | null = null;
  const sub = value(env, SUBAGENT_EFFORT_VARIABLE);
  if (sub !== null) {
    const level = sub.toLowerCase();
    if (LEVELS.includes(level)) subagentEffort = level;
    else {
      problems.push(
        `${SUBAGENT_EFFORT_VARIABLE} is “${sub}”, not low, medium, high, xhigh or max, so it is ignored.`,
      );
    }
  }

  return {
    subagentModel: model === null || model.toLowerCase() === "inherit" ? null : model,
    forceSubagentModel: force === "1",
    effortLevel,
    subagentEffort,
    problems,
  };
}

/** Where an agent's model choice came from, in the documented order. */
export type ModelSource = "call" | "definition" | "environment" | "session";

/**
 * The model an agent is asked to run on, by the documented precedence: the call's alias, then
 * the definition's `model` (`inherit` counts, as the session's), then the variable, then the main
 * conversation's. With the force switch on, the variable (or the main conversation's model) wins
 * over the first two. `name` is null for the main conversation's model. Every name is then mapped
 * to the session's model.
 */
export function agentModelChoice(input: {
  /** The `Agent` call's `model`, when it is one of the aliases the tool takes. */
  call: string | null;
  /** The definition's `model`; `"inherit"` when it says so; null when it has none. */
  definition: string | null;
  env: AgentEnvironment;
}): { name: string | null; from: ModelSource } {
  const { env } = input;
  if (env.forceSubagentModel) {
    return env.subagentModel === null
      ? { name: null, from: "session" }
      : { name: env.subagentModel, from: "environment" };
  }
  if (input.call !== null) return { name: input.call, from: "call" };
  if (input.definition !== null) {
    return input.definition.toLowerCase() === "inherit"
      ? { name: null, from: "definition" }
      : { name: input.definition, from: "definition" };
  }
  if (env.subagentModel !== null) return { name: env.subagentModel, from: "environment" };
  return { name: null, from: "session" };
}

/**
 * The effort a subagent asks for, by the documented precedence: the effort variable, the call's,
 * the definition's, then (not for a fork) the subagent variable. Null: the parent's effort.
 * `"none"`: no effort is sent at all.
 */
export function agentEffortChoice(input: {
  call: string | null;
  definition: string | null;
  fork: boolean;
  env: AgentEnvironment;
}): {
  level: string | null;
  from: "environment" | "call" | "definition" | "subagent-environment" | null;
} {
  if (input.env.effortLevel !== null) return { level: input.env.effortLevel, from: "environment" };
  if (input.call !== null) return { level: input.call, from: "call" };
  if (input.definition !== null) return { level: input.definition, from: "definition" };
  if (!input.fork && input.env.subagentEffort !== null) {
    return { level: input.env.subagentEffort, from: "subagent-environment" };
  }
  return { level: null, from: null };
}
