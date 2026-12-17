/**
 * What auto mode's classifier is told about the session, read from the session's own events:
 * - the person's messages: the prompts of turns the person started (not scheduled prompts,
 *   loops or monitors, which carry an `origin`, nor the turns the engine starts when background
 *   work ends, marked `wake`, nor a run's, marked `dawgRun`, whose prompt is another dawg's
 *   words, nor a group chat's member turn or Continue, marked `group`), their typed text only.
 *   Files they mentioned, MCP resources, attached check logs and content an editor attached
 *   (`attachedParts`) are content, not words, and stay out;
 * - the agent's latest calls: each `tool.started`, by tool name and input. Never a result.
 * A subagent's own first prompt is its task, written by the agent that started it, so a subagent
 * is judged against the person's messages in the session at the top of its tree.
 */
import path from "node:path";
import { checkedEditKind } from "./ci.ts";
import type { CallView } from "./prompt.ts";

/** The parts of a logged event read here. */
export interface EventView {
  event: string;
  payload: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function indices(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((i): i is number => typeof i === "number") : [];
}

/** The typed text of one turn's prompt, without attached check logs or attached content. */
function typedText(prompt: unknown): string | null {
  if (!isRecord(prompt) || !Array.isArray(prompt.content)) return null;
  const attached = new Set([...indices(prompt.checkLogParts), ...indices(prompt.attachedParts)]);
  const texts: string[] = [];
  prompt.content.forEach((part, index) => {
    if (attached.has(index) || !isRecord(part)) return;
    if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
  });
  const text = texts.join("\n").trim();
  return text === "" ? null : text;
}

/** What the person typed in the session, oldest first. */
export function personMessages(events: readonly EventView[]): string[] {
  const out: string[] = [];
  for (const { event, payload } of events) {
    if (event !== "turn.started" || payload.origin !== undefined) continue;
    // Review (round 7): a turn the engine started to say background work ended is dawg's words.
    if (payload.wake === true) continue;
    // Phase 6, milestone 6: a run's prompt is the teammate that handed it the work.
    if (payload.dawgRun !== undefined) continue;
    // Phase 6, milestone 7: a member's turn holds teammates' lines; a Continue is dawg-code's.
    if (payload.group !== undefined) continue;
    const text = typedText(payload.prompt);
    if (text !== null) out.push(text);
  }
  return out;
}

/** The tools that change a file named in their input, and the input key that names it. */
const EDIT_TOOLS: Readonly<Record<string, string>> = {
  Edit: "file_path",
  MultiEdit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
};

/**
 * Added in review (round 7): the files the session's edit tools changed (or set out to change),
 * newest first, no repeats, those that decide what runs first. Absolute, resolved against `cwd`.
 */
export function sessionEdits(
  logs: readonly (readonly EventView[])[],
  cwd: string,
): { path: string; definesWhatRuns: boolean }[] {
  const seen = new Set<string>();
  const out: { path: string; definesWhatRuns: boolean }[] = [];
  for (const events of logs) {
    for (let i = events.length - 1; i >= 0; i--) {
      const { event, payload } = events[i] as EventView;
      if (event !== "tool.started" || typeof payload.toolName !== "string") continue;
      const key = EDIT_TOOLS[payload.toolName];
      const input = payload.input;
      if (key === undefined || !isRecord(input) || typeof input[key] !== "string") continue;
      const file = path.resolve(cwd, input[key] as string);
      if (seen.has(file)) continue;
      seen.add(file);
      out.push({ path: file, definesWhatRuns: checkedEditKind(file) !== null });
    }
  }
  return [...out.filter((e) => e.definesWhatRuns), ...out.filter((e) => !e.definesWhatRuns)];
}

/** The agent's calls so far, oldest first, leaving out `exceptCallId` (the call being judged). */
export function recentCalls(
  events: readonly EventView[],
  limit: number,
  exceptCallId?: string,
): CallView[] {
  const out: CallView[] = [];
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    const { event, payload } = events[i] as EventView;
    if (event !== "tool.started") continue;
    if (exceptCallId !== undefined && payload.toolCallId === exceptCallId) continue;
    if (typeof payload.toolName !== "string") continue;
    out.unshift({ tool: payload.toolName, input: isRecord(payload.input) ? payload.input : {} });
  }
  return out;
}
