/**
 * `--agents` (Claude Code's CLI reference, "--agents flag" in the subagents docs): the session's
 * own subagents, as a JSON object of agent names, each an object of the front matter fields an
 * agent file takes, with `prompt` for its system prompt. They come before the project's and the
 * person's agent files of the same name, need no approval (the person wrote them), and last for
 * this run only. As documented, a file path works in place of the JSON only with `-p`.
 *
 * The value is read whole here, so a mistake is a usage error naming every problem before
 * anything starts; the engine reads it again on `session.create` (it is the protocol's
 * `agents`).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readSessionAgents } from "@dawg/compat";

export class AgentsFlagError extends Error {
  override name = "AgentsFlagError";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The session's own agents from `--agents`, or null when it was not given. */
export async function readAgentsFlag(
  value: string | null,
  options: { cwd: string; print: boolean },
): Promise<Record<string, Record<string, unknown>> | null> {
  if (value === null) return null;
  const inline = value.trim().startsWith("{");
  let text = value;
  if (!inline) {
    if (!options.print) {
      throw new AgentsFlagError(
        '--agents takes a JSON object here, such as \'{"reviewer": {"description": "...", "prompt": "..."}}\'. A file path works only with -p, as in Claude Code.',
      );
    }
    try {
      text = await readFile(path.resolve(options.cwd, value), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new AgentsFlagError(
        code === "ENOENT"
          ? `--agents: there is no file ${value}.`
          : `--agents: could not read ${value} (${(error as Error).message}).`,
      );
    }
  }
  let data: unknown;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (error) {
    throw new AgentsFlagError(
      `--agents: ${inline ? "the JSON given" : value} is not valid JSON (${(error as Error).message}).`,
    );
  }
  if (!isPlainObject(data)) {
    throw new AgentsFlagError(
      `--agents: ${inline ? "the JSON given" : value} should be an object of agent names, each with a description and a prompt.`,
    );
  }
  const read = readSessionAgents(data);
  if (read.problems.length > 0) throw new AgentsFlagError(`--agents: ${read.problems.join(" ")}`);
  // With no problems, every entry is an object (readSessionAgents says so of any that is not).
  return data as Record<string, Record<string, unknown>>;
}
