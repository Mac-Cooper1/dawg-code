/**
 * Messages between main and the engine host, over the utility process's parent port.
 *
 * Main owns the models: downloads, the bundled runtime (llama-server) and the servers. The engine
 * host runs the engine and asks main for a model whenever a session needs one, so a model loads
 * when a session first uses it, and a runtime that restarted is found again.
 *
 * Both sides check what they receive against these schemas and log and drop what does not parse.
 * Only main and the engine host use this file; it imports nothing from Node so the renderer's
 * type-check can include `src/shared`.
 *
 * This file is a contract between two directories. Add to it freely; rename or remove only
 * deliberately.
 */
import { z } from "zod";
import { AwayStateSchema } from "./away.ts";
import { DawgNoticeSchema } from "./dawg-notices.ts";

/** Where a model is served and what it can do: the shape of `Endpoint` in @dawg/models. */
export const ModelEndpointSchema = z.object({
  kind: z.enum(["bundled", "ollama", "lmstudio", "remote"]),
  /** OpenAI-compatible root, including `/v1`. */
  baseUrl: z.string().min(1),
  /** For a remote server that wants one. Read from the Keychain by main; never logged. */
  apiKey: z.string().optional(),
  /** The name the server knows the model by, sent in each request's `model` field. */
  model: z.string(),
  contextWindow: z.number().int().nonnegative(),
  capabilities: z.object({
    tools: z.boolean(),
    vision: z.boolean(),
    reasoning: z.boolean(),
    /** Slots, prompt warm-up and cache save/restore are available (the bundled runtime). */
    cacheControl: z.boolean(),
  }),
  template: z
    .object({
      parallelToolCalls: z.boolean().optional(),
      /** Effort levels the template accepts, weakest first. */
      reasoningEffortLevels: z.array(z.string()).optional(),
    })
    .optional(),
});
export type ModelEndpoint = z.infer<typeof ModelEndpointSchema>;

/** A search service as main hands it to the engine host: the shape of `SearchConfig` in @dawg/engine. */
export const WebSearchConfigSchema = z.object({
  provider: z.enum(["brave", "tavily", "searxng"]),
  /** Read from the Keychain by main; never logged. */
  apiKey: z.string().min(1).optional(),
  /** SearXNG's address. */
  url: z.string().min(1).optional(),
});
export type WebSearchConfig = z.infer<typeof WebSearchConfigSchema>;

/** A model a session may use now, as main hands it to the engine host. */
export const ModelGrantSchema = z.object({
  /**
   * The id sessions use ("qwen3.8-27b-q8", "ollama/qwen3:32b"); see "Model ids" in bridge.ts.
   * It can differ from `endpoint.model`, which is the server's own name for the model.
   */
  modelId: z.string().min(1),
  endpoint: ModelEndpointSchema,
  /**
   * The bundled runtime's slots, which the engine schedules between sessions: the conversation
   * slots they share, and the slots for side requests (titles). Absent for servers, whose
   * requests go out at once.
   */
  slots: z
    .object({
      conversation: z.array(z.number().int().nonnegative()).min(1),
      utility: z.array(z.number().int().nonnegative()).min(1),
    })
    .optional(),
  /**
   * Grows whenever what serves the model changes (the runtime restarted on another port, or
   * loaded another model), so the engine host can tell a grant it holds is out of date.
   */
  generation: z.number().int().nonnegative(),
  /**
   * The engine model profile the catalog names for this model (`CatalogEntry.profile`: sampling,
   * output cap, compaction threshold). Absent when main does not know one (a server's model, a
   * file added by hand); the engine host then picks a profile by the model's family.
   */
  profile: z.string().min(1).optional(),
  /**
   * The helper model, while it runs: a tiny model in a llama-server of its own that answers side
   * requests (titles, WebFetch's page summaries) so they leave the main model alone. Whatever
   * serves the main model, side requests go here; without it, or when it cannot be reached, they
   * go where they always did (the main model's side slot, or the server). Absent while the
   * helper is not downloaded, turned off, starting or failed.
   */
  helper: z
    .object({
      /** Its catalog id ("minicpm5-1b-q8"), which is also `endpoint.model`. */
      modelId: z.string().min(1),
      endpoint: ModelEndpointSchema,
      /** Its slots, which the engine schedules side requests on. */
      slots: z.array(z.number().int().nonnegative()).min(1),
      /** Its engine model profile (`CatalogEntry.profile`): thinking off, and its sampling. */
      profile: z.string().min(1).optional(),
    })
    .optional(),
});
export type ModelGrant = z.infer<typeof ModelGrantSchema>;
export type HelperGrant = NonNullable<ModelGrant["helper"]>;

/** Engine host → main. */
export const HostToMainSchema = z.discriminatedUnion("type", [
  z.object({
    /**
     * A session needs a model. Main makes it available (loading it into the bundled runtime if
     * needed, which can take minutes) and answers with `model-grant` or `model-refused` carrying
     * the same `requestId`.
     */
    type: z.literal("model-request"),
    requestId: z.string().min(1),
    /** Null asks for the default model. */
    modelId: z.string().min(1).nullable(),
  }),
  z.object({
    /**
     * Phase 6: a dawg was deleted. Main moves its folder, `dawgs/<id>` under the data root, to the
     * Trash and answers with `dawg-trashed` carrying the same `requestId`.
     */
    type: z.literal("dawg-trash"),
    requestId: z.string().min(1),
    /** `DAWG_ID_PATTERN` in @dawg/protocol: an id can name nothing but one folder. */
    dawgId: z.string().regex(/^d-[0-9a-z]{8}$/),
  }),
  /**
   * Phase 6, milestone 13: a dawg's run finished, failed or needs the person, window or none.
   * Main shows it as a notification (shared/dawg-notices.ts), unless notifications are off, the
   * dawg is muted, or a window has focus. Never a model's words.
   */
  DawgNoticeSchema.extend({ type: z.literal("dawg-notice") }),
  /**
   * Phase 6, milestone 13: how many dawgs need the person now, for the Dock badge beside the
   * sessions the windows count. Sent when it changes, and once the engine host watches.
   */
  z.object({
    type: z.literal("dawg-attention"),
    count: z.number().int().min(0).max(9999),
  }),
  /**
   * Phase 6, milestone 16: how many runs are at work now, for the menu bar item (shown while any
   * is) and the sleep blocker. Sent when it changes, and once the engine host watches.
   */
  z.object({
    type: z.literal("dawg-working"),
    runs: z.number().int().min(0).max(9999),
  }),
  /** Phase 6, milestone 16: the dawgs' runs have stopped, answering `stop-runs`. */
  z.object({
    type: z.literal("runs-stopped"),
    requestId: z.string().min(1),
  }),
  /** Phase 6, milestone 16: the answer to `away-ask`, with the same `requestId`. */
  z.object({
    type: z.literal("away-state"),
    requestId: z.string().min(1),
    state: AwayStateSchema,
  }),
]);
export type HostToMain = z.infer<typeof HostToMainSchema>;

/** Main → engine host. */
export const MainToHostSchema = z.discriminatedUnion("type", [
  z.object({
    /** A window's protocol connection; the message carries one end of a fresh channel. */
    type: z.literal("connect"),
  }),
  z.object({
    type: z.literal("model-grant"),
    requestId: z.string().min(1),
    grant: ModelGrantSchema,
  }),
  z.object({
    type: z.literal("model-refused"),
    requestId: z.string().min(1),
    /** A sentence for the person: "No model is installed yet. Download one in Settings → Models." */
    message: z.string(),
    /** True when asking again later may work (still downloading, the runtime restarting). */
    retryable: z.boolean(),
  }),
  z.object({
    /**
     * Something about the models changed (one loaded, unloaded or removed; the runtime
     * restarted; a server came or went). Grants held may be out of date: ask again before the
     * next request.
     */
    type: z.literal("models-changed"),
  }),
  z.object({
    /**
     * The search service WebSearch uses, or null for none (Settings → Web). Sent as soon as the
     * engine host starts, before any window connects, and again whenever the person changes it.
     * Sessions opened after it arrives offer WebSearch only when `search` is set.
     */
    type: z.literal("web-config"),
    search: WebSearchConfigSchema.nullable(),
  }),
  z.object({
    /** Phase 6: whether the folder a `dawg-trash` named is in the Trash now. */
    type: z.literal("dawg-trashed"),
    requestId: z.string().min(1),
    ok: z.boolean(),
  }),
  z.object({
    /**
     * Phase 6, milestone 16: what unattended work there is now (runs at work, dawgs that need the
     * person, messages waiting, "Pause all"), for the Quit question and the menu bar item's menu.
     * Answered with `away-state`.
     */
    type: z.literal("away-ask"),
    requestId: z.string().min(1),
  }),
  z.object({
    /**
     * Phase 6, milestone 16 (review): dawg-code is on its way out, and the models go next: stop the
     * dawgs' runs, start no other, and answer `runs-stopped` once their reports are written.
     */
    type: z.literal("stop-runs"),
    requestId: z.string().min(1),
  }),
  z.object({
    /** Phase 6, milestone 16: the menu bar item's "Pause all dawgs" or "Resume all dawgs". */
    type: z.literal("dawg-pause-all"),
    on: z.boolean(),
  }),
  z.object({
    /**
     * Phase 6, milestone 16: the Mac runs on battery and "Pause on battery" is on: no run starts
     * by itself until this says false. Sent as the engine host starts and on every change.
     */
    type: z.literal("dawg-hold"),
    battery: z.boolean(),
  }),
]);
export type MainToHost = z.infer<typeof MainToHostSchema>;
