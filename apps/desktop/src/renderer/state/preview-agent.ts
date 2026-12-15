/**
 * Round 9: the window's side of the agent's preview tools. The engine asks this window
 * (`preview.requested`, connection.ts) to act on a session's page; this passes the request to main
 * for that session's own page in this window (main/preview/agent.ts), and gives main's answer
 * back. It also says what the tool is doing on the call's line (`previewActivity`), and shows the
 * Preview pane when the agent opens a page for the session the window shows, unless the dock
 * holds another pane the person chose.
 */
import type { EventPayload, PreviewAction, PreviewActionResult } from "@dawg/protocol";
import type { DawgBridge } from "../../shared/bridge.ts";
import { previewFolder } from "../../shared/preview.ts";
import { shownSession } from "./dawgs.ts";
import { type Draft, type MutableSession, readItems, writeItems } from "./draft.ts";
import { indexOfId, itemIds } from "./transcript-events.ts";
import type { AppState, ToolCallItem } from "./types.ts";

function refused(note: string): PreviewActionResult {
  return { ok: false, note, content: null, image: null, page: null, cursor: null };
}

export function createPreviewRelay(deps: {
  bridge: DawgBridge;
  getState(): AppState;
  /** Shows the Preview pane in this window. */
  showPreview(): void;
}) {
  return async function act(
    request: EventPayload<"preview.requested">,
  ): Promise<PreviewActionResult> {
    const state = deps.getState();
    const summary = state.sessions[request.sessionId]?.summary;
    if (summary === undefined) {
      return refused("The window that should show this session's preview does not know it.");
    }
    const projectDir = summary.projectDir ?? summary.cwd;
    const opens = request.action.kind === "start" || request.action.kind === "navigate";
    const { layout } = state;
    const shown =
      shownSession(layout) === request.sessionId &&
      (!layout.dockOpen || layout.dockPane === "preview");
    if (opens && shown) deps.showPreview();
    try {
      return await deps.bridge.preview.act({
        page: { sessionId: request.sessionId, projectDir },
        folder: previewFolder(projectDir, summary.cwd),
        action: request.action,
      });
    } catch (error) {
      return refused(
        `The preview could not do that: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

/** What the tool is doing, for its call's line. Addresses and names are the model's words. */
export function previewActivity(action: PreviewAction): string {
  const cut = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);
  switch (action.kind) {
    case "start":
      return `Starting ${cut(action.server)} in the preview`;
    case "stop":
      return `Stopping ${cut(action.server)}`;
    case "servers":
      return "Reading the launch entries";
    case "navigate":
      return `Opening ${cut(action.url)} in the preview`;
    case "history":
      return action.go === "reload" ? "Reloading the preview" : `Going ${action.go} in the preview`;
    case "snapshot":
      return "Reading the preview's page";
    case "screenshot":
      return "Taking an image of the preview";
    case "click":
      return `Clicking ${action.ref} in the preview`;
    case "type":
      return `Typing into ${action.ref} in the preview`;
    case "fill":
      return `Filling ${action.fields.length} field${action.fields.length === 1 ? "" : "s"} in the preview`;
    case "press":
      return `Pressing ${cut(action.key)} in the preview`;
    case "console":
      return "Reading the preview's console";
    case "resize":
      return `Showing the preview at ${action.size} size`;
    case "status":
      return "Checking the preview";
  }
}

/** The reducer's part: the call's line says what the preview is doing. */
export function previewRequested(
  draft: Draft,
  session: MutableSession,
  p: EventPayload<"preview.requested">,
): void {
  const index = indexOfId(readItems(draft, session.id), itemIds.tool(p.toolCallId));
  if (index === -1) return;
  const items = writeItems(draft, session.id);
  const item = items[index] as ToolCallItem;
  items[index] = { ...item, statusLine: previewActivity(p.action) };
}
