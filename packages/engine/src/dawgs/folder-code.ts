/**
 * Code in a dawg's own folder (Phase 6, milestone 20, review): whose folder it is, and what of it a
 * dawg never uses, for `project.inspect`. Clients ask about it in the words of @dawg/protocol's
 * dawg-folder-code.ts, which are true of nothing else: a project's code runs with the person's
 * permissions. So the engine says it, from its own data root and records. A path can look like a
 * dawg's and be a project's.
 *
 * Hooks: those that run a command run in the dawg's sandbox, and those that ask the model, or a
 * subagent of it, reach no more than the dawg does. One that posts to an address, or calls a tool of
 * an MCP server, would act outside the sandbox: the post comes from dawg-code itself, and a server
 * runs as the person. A dawg can write its own settings, so from its folder these two never run,
 * whatever is approved (../hooks/session-hooks.ts). The person's own hooks, and a plugin's, do.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  type HookDefinition,
  hookItemName,
  inlineMcpServers,
  loadAgents,
  loadHooks,
} from "@dawg/compat";
import type { CompatItem, CompatSource, FolderDawg } from "@dawg/protocol";
import { DAWG_FOLDER_CODE, inDawgFolder } from "@dawg/protocol";
import { agentHookNote, agentServerNote } from "../trust/definitions.ts";
import { isDawgFolder } from "./coding-refused.ts";
import { HOME_DIR } from "./folders.ts";
import { DAWGS_DIR, type DawgStore } from "./store.ts";

/** Whether a hook never runs for a dawg, approved or not. */
export function neverRunsForADawg(hook: {
  handler: Pick<HookDefinition["handler"], "type">;
  source: CompatSource;
}): boolean {
  const { type } = hook.handler;
  return (type === "http" || type === "mcp_tool") && inDawgFolder(hook.source);
}

/** The dawg whose own home `folder` is; null for every other folder, one inside it included. */
export async function dawgWhoseHomeIs(
  store: DawgStore,
  dataRoot: string,
  folder: string,
): Promise<FolderDawg | null> {
  if (!isDawgFolder(dataRoot, folder)) return null;
  const real = (at: string) => {
    try {
      return realpathSync.native(at);
    } catch {
      return null;
    }
  };
  const wanted = real(folder);
  if (wanted === null) return null;
  const { dawgs } = await store.list();
  const found = dawgs.find(
    ({ record }) => real(path.join(dataRoot, DAWGS_DIR, record.id, HOME_DIR)) === wanted,
  );
  return found === undefined
    ? null
    : { id: found.record.id, name: found.record.name, handle: found.record.handle };
}

/** What each item says in a dawg's folder: what it never uses is marked, or left out of its notes. */
export async function asInADawgsFolder(
  folder: string,
  homeDir: string,
): Promise<(items: readonly CompatItem[]) => CompatItem[]> {
  const projectDir = path.resolve(folder);
  const [hooks, agents] = await Promise.all([
    loadHooks({ projectDir, homeDir, ofDawg: true }),
    loadAgents({ homeDir, cwd: projectDir }),
  ]);
  const never = new Set(
    hooks.hooks.filter(neverRunsForADawg).map((h) => `${h.source.path}\n${hookItemName(h)}`),
  );
  // An agent file's own: the subagent is used, these parts of it never.
  const parts = new Map<string, { said: string[]; instead: string[] }>();
  for (const def of agents.all) {
    if (!inDawgFolder(def.source)) continue;
    const servers = inlineMcpServers(def);
    const held = def.hooks.filter(neverRunsForADawg);
    if (servers.length + held.length === 0) continue;
    parts.set(def.path, {
      said: [
        ...servers.map(({ name, inline }) => agentServerNote({ name, config: inline })),
        ...held.map(agentHookNote),
      ],
      instead: [
        ...servers.map(({ name }) => DAWG_FOLDER_CODE.neverItsServer(name)),
        ...held.map((hook) => DAWG_FOLDER_CODE.neverItsHook(hookItemName(hook))),
      ],
    });
  }
  return (items) =>
    items.map((item) => {
      if (item.kind === "hook" && never.has(`${item.source.path}\n${item.name}`)) {
        return { ...item, neverForDawg: true as const };
      }
      const part = item.kind === "agent" ? parts.get(item.source.path) : undefined;
      if (part === undefined) return item;
      // The report's own first note is one of these with ", so it waits for your approval".
      const gone = (note: string) =>
        part.said.some((said) => note.startsWith(said.replace(/\.$/, "")));
      return { ...item, notes: [...item.notes.filter((note) => !gone(note)), ...part.instead] };
    });
}
