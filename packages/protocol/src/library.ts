/**
 * Added (Phase 5, round 8): what `@dawg/sdk` asks of the engine beyond what the app and the CLI
 * use. Each piece is off unless a client asks for it in its capabilities (`toolInputDeltas`,
 * `subagentEvents`), so other clients see no change.
 */
import { z } from "zod";

/**
 * `message.delta` `toolInput`: a piece of a tool call's input as the model writes it, for a
 * client that asked for `toolInputDeltas`. Such a delta has empty `text`. The first piece of a
 * call names it; later pieces carry only its index and more JSON text. Pieces of one call come
 * in order; the call's whole input arrives with `tool.started` as usual.
 */
export const ToolInputDeltaSchema = z.object({
  /** The call's place among the reply's calls, from 0. */
  index: z.number().int().nonnegative(),
  /**
   * On the first piece: the id the model gave the call. The engine may give the call another
   * one when it runs (an empty or repeated id), which `tool.started` then carries.
   */
  toolCallId: z.string().optional(),
  /** On the first piece: the tool the call names, as the model wrote it. */
  toolName: z.string().optional(),
  /** JSON text to append to the call's input so far. */
  arguments: z.string(),
});
export type ToolInputDelta = z.infer<typeof ToolInputDeltaSchema>;
