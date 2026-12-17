/**
 * What a chat keeps beside its transcript that a coding session does not (Phase 6, milestone 2):
 * `chats/<session>/chat.json`.
 *
 * Above all it keeps the prompt's start, whole, as the model was sent it. A coding session builds
 * that again from the files each time it opens. A chat may not: its dawg changes its own memory,
 * the person its instructions, and a local model reads a changed start, and all that follows it,
 * from the beginning. So the same bytes are sent until the chat is shortened, across restarts too.
 *
 * The exception is dawg-code itself. Its tools and its texts change with an update, and a model
 * told of the old ones would call tools that are no longer so. `texts` says which ones the start
 * was made from, and another version's is made again when the chat opens.
 *
 * The file is a convenience that a wrong one must not hurt: anything in it that does not read is
 * as if it were missing, and the start is then made as for a new chat.
 */
import path from "node:path";
import { EffortSchema } from "@dawg/protocol";
import { z } from "zod";
import type { ToolSchema } from "../contracts/model.ts";
import type { PromptPrefix } from "../contracts/prompt.ts";
import { readSmallFile, replaceFile, utf8 } from "./files.ts";

export const CHAT_STATE_FILE = "chat.json";
/** A start is a few hundred KB at most: 32 KB of instructions, and the tools. */
const MAX_BYTES = 8 * 1024 * 1024;

const ToolSchemaSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  // Kept as it is read: the order of its keys is part of what the model sees.
  parameters: z.custom<ToolSchema["parameters"]>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
});

const ChatStateSchema = z.object({
  v: z.literal(1),
  start: z
    .object({
      /** Which of dawg-code's own texts and tools it was made from. */
      texts: z.string(),
      system: z.string(),
      /** Where the dawg's own part begins in `system`. */
      own: z.number().int().nonnegative(),
      tools: z.array(ToolSchemaSchema),
      /** The index it shows, by its digest. */
      index: z.string(),
    })
    .nullable(),
  /** The index as this chat last saw it, by its digest: what it wrote itself is no news to it. */
  seen: z.string(),
  /** The dawg's folder when the start was made, so a moved data root is noticed. */
  folder: z.string(),
  /** The chat went into plan mode by itself, so it is there alone. */
  planning: z.boolean(),
  /** The record's, when the chat last took them: one changed since is the person's newer word. */
  model: z.string().nullable(),
  effort: EffortSchema.nullable(),
  /**
   * Milestone 6: when the last run of its dawg ended that this chat was told of; a later one is
   * news at its next turn. Absent: none since the chat was opened.
   */
  ranSeen: z.number().nonnegative().optional(),
  /**
   * Milestone 5: the changes to memory made in this chat, by id, as its transcript last told them
   * (true: undone), so one undone while it was closed is told when it opens.
   */
  told: z.record(z.string().max(64), z.boolean()).optional(),
  /** Milestone 5: the index's size when the chat was last told to tidy it; null while it is not near. */
  tidy: z.object({ lines: z.number().int(), bytes: z.number().int() }).nullable().optional(),
});
export type ChatState = z.infer<typeof ChatStateSchema>;

export async function readChatState(sessionDir: string): Promise<ChatState | null> {
  const read = await readSmallFile(path.join(sessionDir, CHAT_STATE_FILE), MAX_BYTES);
  if (read.kind !== "ok") return null;
  try {
    const parsed = ChatStateSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeChatState(sessionDir: string, state: ChatState): Promise<void> {
  await replaceFile(path.join(sessionDir, CHAT_STATE_FILE), `${JSON.stringify(state)}\n`);
}

export function prefixOf(start: NonNullable<ChatState["start"]>): PromptPrefix {
  return { system: { role: "system", content: start.system }, tools: start.tools };
}
