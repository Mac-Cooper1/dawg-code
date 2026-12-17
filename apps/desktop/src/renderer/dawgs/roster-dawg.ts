/**
 * Phase 6, milestone 6: a dawg as the roster knows it, for what names it outside the tab: a
 * handoff's row, the first-handoff card, a teammate's ask. Its picture and role are the roster's;
 * a dawg the roster does not hold (deleted since, or not watched yet) is drawn with the app's own
 * head and the name the engine gave.
 */
import type { Dawg, DawgPicture, DawgState } from "@dawg/protocol";
import { useAppStore } from "../state/store.ts";

const NO_PICTURE: DawgPicture = { kind: "drawing", drawing: "mark", color: "blue" };

export interface RosterDawg {
  id: string;
  name: string;
  role: string | null;
  picture: DawgPicture;
  state: DawgState;
}

export function rosterDawg(dawg: Dawg | undefined, id: string, name: string): RosterDawg {
  if (dawg === undefined) return { id, name, role: null, picture: NO_PICTURE, state: "resting" };
  return { id, name: dawg.name, role: dawg.role, picture: dawg.picture, state: dawg.state };
}

/** The roster's dawg by its id, with the name to fall back on. */
export function useRosterDawg(id: string | null, name: string): RosterDawg | null {
  const dawg = useAppStore((state) => (id === null ? undefined : state.dawgs.dawgs[id]));
  return id === null ? null : rosterDawg(dawg, id, name);
}
