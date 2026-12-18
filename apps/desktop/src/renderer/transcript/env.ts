/**
 * What every transcript item may need besides its own data: paths for display and the actions
 * it can take. The transcript builds one stable object per session, so memoised items do not
 * re-render when the app shell passes new callback functions.
 */
import type { PermissionResponse, PlanResponse, QuestionResponse } from "@dawg/protocol";
import type { ElicitationAnswer } from "../state/types.ts";

export interface TranscriptEnv {
  /** Phase 6, milestone 9: the session the transcript is of, for a card that answers itself. */
  sessionId: string;
  /** The session's working directory, to show paths relative to it. */
  cwd: string;
  homeDir: string;
  setItemOpen(itemId: string, open: boolean): void;
  showCardAgain(requestId: string, shown: boolean): void;
  respondPermission(requestId: string, response: PermissionResponse): void;
  respondQuestion(requestId: string, response: QuestionResponse): void;
  respondPlan(requestId: string, response: PlanResponse): void;
  /** Answers an MCP server's request for input. */
  respondElicitation(requestId: string, answer: ElicitationAnswer): void;
  openLink(url: string): void;
  /** Absent until the Changes pane exists; the "Open in Changes" link is hidden then. */
  openInChanges: ((filePath: string) => void) | null;
  /**
   * Opens the review of a project's code (the trust dialog), for the line about hooks that wait
   * for approval. Null when the shell offers none; the Review button is hidden then.
   */
  reviewProjectCode: ((projectDir: string) => void) | null;
  /**
   * Shows a subagent's own transcript, from its card ("Open transcript"). Null where there is
   * nowhere to show it (inside an agent's transcript); the button is hidden then.
   */
  openSubagent: ((agentId: string) => void) | null;
  /**
   * Phase 6, milestone 5: undoes what a dawg remembered, or puts it back, from its line. Resolves
   * with the engine's words when it refused, else null. Null where it cannot be done; the
   * button is hidden then.
   */
  undoMemory:
    | ((dawgId: string, changeId: string, undone: boolean) => Promise<string | null>)
    | null;
  /**
   * Phase 6, milestone 14: opens a dawg on the Dawgs side, from what a coding session sent it.
   * Absent or null where it cannot; the link is hidden then.
   */
  openDawg?: ((dawgId: string) => void) | null;
}
