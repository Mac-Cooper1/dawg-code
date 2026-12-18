/**
 * Phase 6, milestone 16: the menu bar item's menu, from what the engine host says of the work now
 * (shared/away.ts), in the approved design's words (shared/away-words.ts): the dawgs at work, then
 * those that need the person, each opening that dawg; "Pause all dawgs" (or "Resume all dawgs"
 * while paused), "Open dawg-code" and "Quit completely".
 *
 * A dawg is written out as notifications write it (`noticeName`). Its line under the name is the
 * roster's, written out on one line and cut, as the window's roster shows it.
 */
import { visibleLine } from "@dawg/protocol";
import type { AwayDawg, AwayState } from "../../shared/away.ts";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import { noticeName } from "../../shared/dawg-notices.ts";
import type { TrayItem } from "./system.ts";

/** A line under a name, at most this many characters. */
const LINE_CHARACTERS = 60;

export interface TrayActions {
  /** At its run in Activity, when it has one at work or waiting. */
  openDawg(dawgId: string, runId: string | null): void;
  setPauseAll(on: boolean): void;
  openApp(): void;
  quitCompletely(): void;
}

function lineOf(dawg: AwayDawg): string | undefined {
  if (dawg.line === null) return undefined;
  const line = visibleLine(dawg.line, LINE_CHARACTERS);
  return line === "" ? undefined : line.charAt(0).toUpperCase() + line.slice(1);
}

export function trayMenu(state: AwayState, actions: TrayActions): TrayItem[] {
  const items: TrayItem[] = [];
  const group = (heading: string, dawgs: readonly AwayDawg[]) => {
    if (dawgs.length === 0) return;
    items.push({ label: heading, enabled: false });
    for (const dawg of dawgs) {
      const sublabel = lineOf(dawg);
      items.push({
        label: noticeName(dawg.name),
        ...(sublabel === undefined ? {} : { sublabel }),
        click: () => actions.openDawg(dawg.dawgId, dawg.runId),
      });
    }
  };
  group(AWAY_WORDS.working, state.working);
  group(AWAY_WORDS.needsYou, state.needs);
  if (items.length === 0) items.push({ label: AWAY_WORDS.nobodyWorking, enabled: false });
  items.push({ label: "", separator: true });
  items.push(
    state.pauseAll
      ? { label: AWAY_WORDS.resumeAll, click: () => actions.setPauseAll(false) }
      : { label: AWAY_WORDS.pauseAll, click: () => actions.setPauseAll(true) },
  );
  items.push({ label: AWAY_WORDS.openApp, click: () => actions.openApp() });
  items.push({ label: "", separator: true });
  items.push({ label: AWAY_WORDS.quitCompletely, click: () => actions.quitCompletely() });
  return items;
}
