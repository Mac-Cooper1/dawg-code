/**
 * Added (Phase 5, round 9): `autoVerify`. Claude Code's desktop docs: when it is on (the default),
 * Claude "automatically verifies code changes after editing files" before it completes its
 * response; `"autoVerify": false` in the launch file, or the Browser pane's "Auto-verify changes"
 * switch, turns it off.
 *
 * dawg's way, decided where the docs are silent:
 * - When the model ends a turn of a main session in which a file tool changed files, the engine
 *   asks the session's window whether a page is open in its preview and whether auto-verify is on
 *   (the pane's switch and the launch file's `autoVerify` both; the app answers). When both, the
 *   turn goes on with a note telling the model to check its change in the preview first.
 * - Once per turn, so a model that cannot verify is never held in a loop.
 * - Not for subagents: their parent checks their work.
 * - Edits made through Bash do not count: the engine cannot tell what a command changed.
 * - Nothing is asked when the window does not answer within a few seconds; the turn ends.
 */
import type { PreviewAccess } from "../contracts/preview.ts";

export const AUTO_VERIFY_ASK_MS = 3000;

export interface AutoVerifyOptions {
  /** Whether the model takes images (a screenshot is then worth suggesting). */
  vision(): boolean;
  /** How long the window may take to say whether a page is open. */
  askMs?: number;
}

export class AutoVerify {
  readonly #preview: PreviewAccess;
  readonly #options: AutoVerifyOptions;
  /** The turn whose edits are counted, and whether a file tool changed something in it. */
  #turnId: string | null = null;
  #edited = false;
  #asked = false;

  constructor(preview: PreviewAccess, options: AutoVerifyOptions) {
    this.#preview = preview;
    this.#options = options;
  }

  /** After a batch of calls: whether any file tool changed a file. */
  noteBatch(
    turnId: string | null,
    executed: readonly { touched: { written: readonly string[] } }[],
  ): void {
    if (turnId === null) return;
    this.#turn(turnId);
    if (executed.some((call) => call.touched.written.length > 0)) this.#edited = true;
  }

  /**
   * When the model ends the turn: the note that keeps it going to check its change in the
   * preview, or null to let it end.
   */
  async atStop(turn: { turnId: string; signal: AbortSignal }): Promise<string | null> {
    this.#turn(turn.turnId);
    if (!this.#edited || this.#asked || turn.signal.aborted) return null;
    this.#asked = true;
    const waiting = AbortSignal.any([
      turn.signal,
      AbortSignal.timeout(this.#options.askMs ?? AUTO_VERIFY_ASK_MS),
    ]);
    let status: Awaited<ReturnType<PreviewAccess["act"]>>;
    try {
      status = await this.#preview.act({ kind: "status" }, { toolCallId: "auto-verify" }, waiting);
    } catch {
      return null;
    }
    if (turn.signal.aborted || !status.ok || status.page === null || status.autoVerify !== true) {
      return null;
    }
    return autoVerifyNote(this.#options.vision());
  }

  #turn(turnId: string): void {
    if (this.#turnId === turnId) return;
    this.#turnId = turnId;
    this.#edited = false;
    this.#asked = false;
  }
}

/**
 * dawg's note to the model. Review (round 9): it never names the page's address or title, which
 * the page can set to any text; the model reads those with the tools, inside the page block.
 */
export function autoVerifyNote(vision: boolean): string {
  const look = vision
    ? "read the page with PreviewSnapshot and look at it with PreviewScreenshot"
    : "read the page with PreviewSnapshot";
  return [
    "You changed files in this turn, and this session's preview has a page open.",
    `Before you finish, check that the change works there: ${look}, and look for errors with PreviewConsole. Fix what you find.`,
    "If the change cannot show in the preview, say so in one sentence and finish.",
  ].join(" ");
}
