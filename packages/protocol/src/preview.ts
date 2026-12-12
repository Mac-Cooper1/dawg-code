/**
 * The agent's use of the app's browser preview (Phase 5 spec, "Browser preview, split view, PR
 * status"; added in round 9). Additive to protocol version 3: one optional client capability, one
 * optional `initialize` result field, one event and one method, all new.
 *
 * The preview is the app's: a page main owns per session and window, showing only addresses on
 * this Mac. The engine offers a session the preview tools (`PreviewSnapshot`, `PreviewClick`…)
 * only when the client that opens it says it has a preview (`capabilities.preview`), so the CLI
 * and `-p` never see them. A tool call asks the app to act on the calling session's page with
 * `preview.requested`, which every connection holding the session receives (a window shows that
 * dawg is using the preview) and only the one whose `previewChannel` it names acts on; that one
 * answers with `preview.respond`. A subagent's calls act on its parent's page.
 *
 * What the app reads from a page is the page's own text, so it is untrusted: the engine hands it
 * to the model as bounded tool output, marked as page content, and nothing in it instructs dawg.
 */
import { z } from "zod";
import { SessionIdSchema, SubagentLabelSchema, TimestampSchema } from "./common.ts";

/** Bounds on what goes either way. The app keeps under them; the schemas refuse anything over. */
export const PREVIEW_LIMITS = {
  /** Characters of page text (a snapshot, console lines) a result carries. */
  contentChars: 60_000,
  /** Characters of dawg's own note in a result. */
  noteChars: 4_000,
  /** Bytes of a screenshot, decoded. */
  imageBytes: 3 * 1024 * 1024,
  /** Characters of an address. */
  urlChars: 8192,
  /** Characters of text typed or a value filled in. */
  inputChars: 10_000,
  /** Fields one fill sets. */
  fields: 50,
  /** Characters of a server's name. */
  serverChars: 200,
} as const;

/** An element a snapshot listed: "e12". Never given to another element of the session's page. */
export const PreviewRefSchema = z
  .string()
  .regex(/^e[1-9]\d{0,5}$/, "Not a reference from a snapshot");

const KEY_NAMES =
  "Enter|Tab|Escape|Backspace|Delete|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F[1-9]|F1[0-2]|[A-Za-z0-9]|[-=\\[\\];',./`\\\\]";

/** A key, with modifiers first: "Enter", "Shift+Tab", "Meta+a". */
export const PreviewKeySchema = z
  .string()
  .regex(new RegExp(`^(?:(?:Shift|Control|Alt|Meta)\\+){0,4}(?:${KEY_NAMES})$`), "Not a key");

/** The sizes the page can be shown at, as CSS pixels: phone 390×844, tablet 820×1180, desktop the pane's own. */
export const PreviewSizeSchema = z.enum(["phone", "tablet", "desktop"]);
export type PreviewSize = z.infer<typeof PreviewSizeSchema>;

const ServerName = z.string().min(1).max(PREVIEW_LIMITS.serverChars);
const Url = z.string().min(1).max(PREVIEW_LIMITS.urlChars);

/** What the engine asks the app to do with the session's page. */
export const PreviewActionSchema = z.discriminatedUnion("kind", [
  /** Start a launch file's server, or use it if it runs, and open its page. */
  z.object({ kind: z.literal("start"), server: ServerName }),
  /** Stop a launch file's server. */
  z.object({ kind: z.literal("stop"), server: ServerName }),
  /** The launch files' servers and whether each runs. */
  z.object({ kind: z.literal("servers") }),
  /** Open an address on this Mac. */
  z.object({ kind: z.literal("navigate"), url: Url }),
  /** Back, forward or reload. */
  z.object({ kind: z.literal("history"), go: z.enum(["back", "forward", "reload"]) }),
  /** The page as text, with a reference for each element that can be acted on. */
  z.object({ kind: z.literal("snapshot") }),
  /** An image of the page as it shows. */
  z.object({ kind: z.literal("screenshot") }),
  z.object({ kind: z.literal("click"), ref: PreviewRefSchema }),
  /** Types into a field, after what it holds; `submit` presses Enter after. */
  z.object({
    kind: z.literal("type"),
    ref: PreviewRefSchema,
    text: z.string().max(PREVIEW_LIMITS.inputChars),
    submit: z.boolean(),
  }),
  /** Sets fields' values: text, a choice's label or value, or true/false for a box. */
  z.object({
    kind: z.literal("fill"),
    fields: z
      .array(
        z.object({
          ref: PreviewRefSchema,
          value: z.union([z.string().max(PREVIEW_LIMITS.inputChars), z.boolean()]),
        }),
      )
      .min(1)
      .max(PREVIEW_LIMITS.fields),
  }),
  /** Presses a key in the page: on `ref` when given, else where the focus is. */
  z.object({ kind: z.literal("press"), key: PreviewKeySchema, ref: PreviewRefSchema.nullable() }),
  /** Console messages and failed requests after `since` (a result's `cursor`), or all kept. */
  z.object({
    kind: z.literal("console"),
    since: z.number().int().nonnegative().nullable(),
    errorsOnly: z.boolean(),
  }),
  z.object({ kind: z.literal("resize"), size: PreviewSizeSchema }),
  /** Whether a page is open, and whether its changes are checked after edits (`autoVerify`). */
  z.object({ kind: z.literal("status") }),
]);
export type PreviewAction = z.infer<typeof PreviewActionSchema>;
export type PreviewActionKind = PreviewAction["kind"];

/** The app's answer. */
export const PreviewActionResultSchema = z.object({
  /** False when the action could not be done; `note` says why. */
  ok: z.boolean(),
  /** dawg's own words about what happened, never the page's: those go in `content` and `page`. */
  note: z.string().max(PREVIEW_LIMITS.noteChars),
  /** Text from the page (a snapshot, console lines, titles), cut to size: untrusted. */
  content: z.string().max(PREVIEW_LIMITS.contentChars).nullable(),
  /** A screenshot, base64 without a data-URL prefix. */
  image: z
    .object({
      mediaType: z.enum(["image/png", "image/jpeg"]),
      data: z
        .string()
        .max(Math.ceil((PREVIEW_LIMITS.imageBytes * 4) / 3) + 4)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
    })
    .nullable(),
  /** The page afterwards, or null when none is open. Both are the page's to set: untrusted. */
  page: z.object({ url: Url, title: z.string().max(1000) }).nullable(),
  /** For `console`: what to pass as `since` next time. */
  cursor: z.number().int().nonnegative().nullable(),
  /** For `status`: whether changes are checked in the preview after edits. */
  autoVerify: z.boolean().optional(),
});
export type PreviewActionResult = z.infer<typeof PreviewActionResultSchema>;

/**
 * The engine asks the app to act on the session's page. Sent live to every connection holding the
 * session; never stored or replayed. Only the connection whose `previewChannel` (from
 * `initialize`) equals `channel` acts and answers.
 */
export const PreviewRequestedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  requestId: z.string().min(1),
  /** The call it is for: the session's own, or its subagent's (`agent`). */
  toolCallId: z.string().min(1),
  /** The connection that acts. */
  channel: z.string().min(1),
  /** The subagent whose call it is; null for the session's own. */
  agent: SubagentLabelSchema.nullable(),
  action: PreviewActionSchema,
});

export type PreviewRequestedEvent = z.infer<typeof PreviewRequestedEventSchema>;

export const PreviewRespondParamsSchema = z.object({
  sessionId: SessionIdSchema,
  requestId: z.string().min(1),
  result: PreviewActionResultSchema,
});

/** `preview.respond`: `RequestNotFound` when the request is unknown, answered, or not this connection's. */
export const PreviewRespondMethod = {
  params: PreviewRespondParamsSchema,
  result: z.object({}),
};
