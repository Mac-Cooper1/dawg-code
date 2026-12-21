/**
 * Dawgs in the library (Phase 6, milestone 19): the roster, and finding the dawg a query talks with.
 * A program lists dawgs and talks with them. Making, changing and deleting one, and its grants, jobs
 * and group chats, stay the person's: the app and `dawg dawgs` do those.
 */
import { homedir } from "node:os";
import {
  type Dawg,
  type DawgChatChoice,
  type SessionSummary,
  visibleLine,
  writtenDawgHandle,
} from "@dawg/protocol";
import type { DawgInfo } from "./types.ts";

/**
 * Every dawg of a data root, in the order they were made. No engine starts and nothing is changed.
 * One whose record cannot be read is left out. `env` as in a query's options: `DAWG_HOME`, else
 * `.dawg` in `HOME`, is where they are.
 */
export async function listDawgs(
  options: { env?: Record<string, string | undefined> } = {},
): Promise<DawgInfo[]> {
  // Loaded when it is asked for: a query's own process needs nothing of the engine.
  const { DawgDesk, resolveDawgHome } = await import("@dawg/engine");
  const env = options.env ?? process.env;
  const homeDir = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  const { dawgs } = await new DawgDesk({ dataRoot: resolveDawgHome({ env, homeDir }) }).roster();
  return dawgs.map(({ id, name, handle, role, description, state }) => ({
    id,
    name,
    handle,
    role,
    description,
    state,
  }));
}

/** The dawg a handle (or an id) names among these. Throws, naming them, when there is none. */
export function dawgNamed(handle: string, dawgs: readonly Dawg[]): Dawg {
  const bare = handle.trim().replace(/^@/, "");
  const written = writtenDawgHandle(handle.trim());
  const found =
    dawgs.find(({ id }) => id === bare) ?? dawgs.find((dawg) => dawg.handle === written);
  if (found !== undefined) return found;
  const there = dawgs.map((dawg) => `@${dawg.handle}`).join(", ");
  throw new Error(
    `There is no dawg @${visibleLine(bare, 40)}. ${there === "" ? "There are no dawgs yet." : `There are ${there}.`}`,
  );
}

/**
 * The chat a query asks for: the one it resumes, the dawg's latest (`continue`), or a new one. One
 * the person archived is put away: only `resume` opens it (review).
 */
export function chatChoice(
  options: { resume?: string | undefined; continue?: boolean | undefined },
  chats: readonly SessionSummary[],
): DawgChatChoice {
  if (options.resume !== undefined) return { kind: "saved", sessionId: options.resume };
  const latest = options.continue === true ? chats.find(({ archived }) => !archived) : undefined;
  return latest === undefined ? { kind: "new" } : { kind: "saved", sessionId: latest.id };
}

/** Options a chat with a dawg never takes: they would give it a setup from outside. */
const NOT_FOR_A_DAWG = ["mcpServers", "strictMcpConfig", "agents", "outputFormat"] as const;

/** Which of them a query gives, for the refusal. */
export function notForADawg(options: Partial<Record<string, unknown>>): string[] {
  return NOT_FOR_A_DAWG.filter((name) => {
    const value = options[name];
    if (value === undefined || value === false) return false;
    return typeof value !== "object" || value === null || Object.keys(value).length > 0;
  });
}
