/**
 * The dawg whose chat a session is, by name, for the panes beside it (Phase 6, milestone 4). Null
 * for every other session. Milestone 8: a group chat's conversation counts as a dawg's too, by the
 * group chat's name: nothing of the app's runs in its folder either.
 */
import { useAppStore } from "../state/store.ts";
import { GROUP_WORDS } from "./group-words.ts";
import { WORDS } from "./words.ts";

export function useChatDawgName(sessionId: string): string | null {
  return useAppStore((state) => {
    const summary = state.sessions[sessionId]?.summary;
    const owner = summary?.dawg?.id ?? summary?.group?.id ?? state.dawgs.chatOwners[sessionId];
    if (owner === undefined) return null;
    const { groups, unreadable } = state.dawgs.groups;
    if (owner in groups || owner in unreadable || summary?.group !== undefined) {
      return groups[owner]?.name ?? unreadable[owner]?.name ?? GROUP_WORDS.unnamed;
    }
    return state.dawgs.dawgs[owner]?.name ?? state.dawgs.unreadable[owner]?.name ?? WORDS.unnamed;
  });
}

/** Milestone 17: the dawg whose chat a session is, by id, for the panes to open its views. */
export function useChatDawgId(sessionId: string): string | null {
  return useAppStore(
    (state) =>
      state.sessions[sessionId]?.summary.dawg?.id ?? state.dawgs.chatOwners[sessionId] ?? null,
  );
}
