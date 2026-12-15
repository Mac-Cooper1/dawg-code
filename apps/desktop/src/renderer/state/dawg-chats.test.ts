/**
 * Phase 6, milestone 2: a chat with a dawg can be open in this window (`/resume` with its id opens
 * it), and the coding side lists it nowhere: not in the sidebar, the palette or the projects.
 */
import { expect, it } from "vitest";
import { buildSource } from "../app/palette/items.ts";
import { HOME, makeSnapshot, makeSummary, PROJECT } from "./__fixtures__/streams.ts";
import { emptyEngineSlice, reduceAll } from "./reducer.ts";
import { selectSidebar } from "./selectors.ts";
import { initialAppState } from "./store.ts";
import type { AppActions, AppStore } from "./types.ts";

it("shows a chat with a dawg nowhere among the sessions", () => {
  const home = `${HOME}/.dawg/dawgs/d-7k2m9x4q/home`;
  const chat = makeSummary("chat", {
    title: "Batteries",
    cwd: home,
    projectDir: home,
    dawg: { id: "d-7k2m9x4q", main: true },
  });
  const slice = reduceAll(emptyEngineSlice(), [
    { type: "snapshot", snapshot: makeSnapshot(makeSummary("s1", { title: "Fix the split" })) },
    { type: "snapshot", snapshot: makeSnapshot(chat) },
  ]);
  const state: AppStore = {
    ...initialAppState(HOME),
    ...slice,
    resolvedTheme: "dark",
    onboarding: null,
    actions: {} as AppActions,
  };
  expect(Object.keys(state.sessions).sort()).toEqual(["chat", "s1"]);
  expect(Object.keys(state.projects)).toEqual([PROJECT]);
  const rows = selectSidebar(state, Date.now()).flatMap((group) => group.rows);
  expect(rows.map(({ sessionId }) => sessionId)).toEqual(["s1"]);
  const { sessions } = buildSource(state, Date.now());
  expect(sessions.map(({ row }) => row.sessionId)).toEqual(["s1"]);
});
