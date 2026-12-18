/**
 * Phase 6, milestone 14: "Send to a dawg…" in a coding session. The composer's words go to a dawg
 * as a message that does not wait (`dawg.send`): the dawg works on them alone, in a run of its own,
 * and the session goes on. The person chose the dawg; the transcript says it was sent.
 *
 * - The message is the person's words to the dawg from elsewhere: it approves nothing there, and
 *   nothing it names is read (the engine's rule for every message an inbox holds).
 * - Nothing of the session goes with it: only the words in the composer, as they are.
 * - The line that says it was sent is the window's own, kept after the item it came after. It is
 *   not in the session's log, so a transcript read again (a reconnect) no longer shows it.
 */
import type { MethodName, MethodParams, MethodResult, SessionId } from "@dawg/protocol";
import type { SentLine, TranscriptItem, UiState } from "./types.ts";

export interface SendToDawgActions {
  /** Opens "Send to a dawg…" for a coding session, or closes it (null). */
  openSendToDawg(sessionId: SessionId | null): void;
  /**
   * Sends the words to a dawg as a message that does not wait, then shows in the session's
   * transcript that it was sent. Resolves with the engine's words when it refused, else null.
   */
  sendToDawg(sessionId: SessionId, dawgId: string, message: string): Promise<string | null>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export interface SendToDawgDeps {
  request: Request;
  sentence(error: unknown): string;
  setUi(update: (ui: UiState) => UiState): void;
  /** The session's transcript as it is now. */
  items(sessionId: SessionId): readonly TranscriptItem[];
  /** A dawg's name as the roster shows it. */
  nameOf(dawgId: string): string;
  nextId(): string;
}

export function sendToDawgActions(deps: SendToDawgDeps): SendToDawgActions {
  return {
    openSendToDawg(sessionId) {
      deps.setUi((ui) =>
        (ui.sendToDawg ?? null) === sessionId ? ui : { ...ui, sendToDawg: sessionId },
      );
    },
    async sendToDawg(sessionId, dawgId, message) {
      const text = message.trim();
      try {
        await deps.request("dawg.send", { dawgId, message: text });
      } catch (error) {
        return deps.sentence(error);
      }
      const items = deps.items(sessionId);
      const last = items.at(-1) ?? null;
      const line: SentLine = {
        id: `sent-${deps.nextId()}`,
        afterItemId: last?.id ?? null,
        seq: last?.seq ?? 0,
        dawgId,
        name: deps.nameOf(dawgId),
        text,
      };
      deps.setUi((ui) => ({
        ...ui,
        sendToDawg: null,
        sentToLast: dawgId,
        sentToDawgs: {
          ...ui.sentToDawgs,
          [sessionId]: [...(ui.sentToDawgs?.[sessionId] ?? []), line],
        },
      }));
      return null;
    },
  };
}

/**
 * The transcript with the lines of what was sent to dawgs, each after the item it came after (at
 * the end when that item is gone). Pure; the same array when there are none.
 */
export function withSentLines(
  items: readonly TranscriptItem[],
  lines: readonly SentLine[] | undefined,
): readonly TranscriptItem[] {
  if (lines === undefined || lines.length === 0) return items;
  const after = new Map<string, SentLine[]>();
  const ids = new Set(items.map((item) => item.id));
  for (const line of lines) {
    const key = line.afterItemId !== null && ids.has(line.afterItemId) ? line.afterItemId : "";
    after.set(key, [...(after.get(key) ?? []), line]);
  }
  const item = (line: SentLine): TranscriptItem => ({
    kind: "sent",
    id: line.id,
    turnId: null,
    seq: line.seq,
    dawgId: line.dawgId,
    name: line.name,
    text: line.text,
  });
  const out: TranscriptItem[] = [];
  for (const each of items) {
    out.push(each);
    for (const line of after.get(each.id) ?? []) out.push(item(line));
  }
  for (const line of after.get("") ?? []) out.push(item(line));
  return out;
}
