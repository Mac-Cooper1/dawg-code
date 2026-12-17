/**
 * The dawg whose chat a session is, by name, for the panes beside it (Phase 6, milestone 4). Null
 * for every other session.
 */
import { useAppStore } from "../state/store.ts";
import { WORDS } from "./words.ts";

export function useChatDawgName(sessionId: string): string | null {
  return useAppStore((state) => {
    const owner = state.sessions[sessionId]?.summary.dawg?.id ?? state.dawgs.chatOwners[sessionId];
    if (owner === undefined) return null;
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
