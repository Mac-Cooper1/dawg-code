/**
 * Where the model comes from: a remote OpenAI-compatible endpoint (probed for its real context
 * window), or a local model file run by the bundled llama-server under the supervisor.
 *
 * Side requests (session titles, WebFetch's page summaries) go to the helper model when the app
 * has downloaded it into the shared Hugging Face cache and the person has not turned it off
 * (`<data root>/helper-model.json`): a second bundled llama-server, started beside the model
 * whatever the model is. Until it is ready, or when it fails, they go where they always did.
 *
 * The API key comes from `DAWG_API_KEY` only. It is handed to the HTTP client and nowhere else:
 * never printed, logged or written.
 */
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  createModelClient,
  type EndpointDescription,
  type ModelClient,
  type ModelConnection,
  type ModelProvider,
  RuntimeError,
  type SideRoute,
  SlotScheduler,
  sideClient,
} from "@dawg/engine";
import {
  connectRemote,
  type DiscoveredModel,
  type DiscoveredServer,
  type Endpoint,
  findDownloadedHelper,
  helperPaths,
  helperRuntimeConfig,
  loadCatalog,
  probeLmStudio,
  probeOllama,
  RuntimeSupervisor,
  readHelperEnabled,
  requestJson,
  resolveHubCacheDir,
  resolveRuntimeBinary,
  RuntimeError as SupervisorError,
  savedStartsDir,
  savedStartsEnabled,
  toEndpoint,
  twoSlotLayout,
} from "@dawg/models";

/** Why the model could not be set up: the person's input, or the model side. */
export class ModelSetupError extends Error {
  override name = "ModelSetupError";
  readonly kind: "usage" | "model";

  constructor(kind: "usage" | "model", message: string) {
    super(message);
    this.kind = kind;
  }
}

/** A model a session may switch to, for a model picker (`dawg acp`'s config options). */
export interface ModelChoice {
  id: string;
  contextWindow: number;
  /** The listing says it reads images. */
  vision: boolean;
}

export interface ModelSetup {
  provider: ModelProvider;
  /** The model a session gets when it names none. */
  defaultModel: string;
  /** For `/status`: where a model's requests go. */
  describe(modelId: string): EndpointDescription | null;
  /**
   * The models a session may switch to, as the app's model picker lists them: what the endpoint
   * serves, or the one model file that is loaded. Asked afresh on each call.
   */
  available?(): Promise<ModelChoice[]>;
  /** Stops the bundled runtime and the helper model, if started. Safe to call more than once. */
  close(): Promise<void>;
  /**
   * Added (round 7 follow-up): true once the helper model is ready for side requests; false at
   * once when there is none, or when it fails to start. For a one-off side request that should
   * go to the helper (`dawg auto-mode critique`), which would otherwise go out before it loads.
   */
  helperReady?(): Promise<boolean>;
}

export interface ModelSetupOptions {
  endpoint: string | null;
  modelFile: string | null;
  contextSize: number | null;
  model: string | null;
  env: NodeJS.ProcessEnv;
  /** The data root (`~/.dawg`): runtime logs and slot caches go under it. */
  dawgHome: string;
  log: (line: string) => void;
}

/** Default context window per conversation for `--model-file`. */
export const DEFAULT_CONTEXT_SIZE = 32_768;

export const NO_MODEL_MESSAGE =
  "No model to talk to. Pass --endpoint <url> (an OpenAI-compatible root such as " +
  "http://127.0.0.1:8080/v1; put the key, if any, in DAWG_API_KEY), set DAWG_ENDPOINT, or pass " +
  "--model-file <path.gguf> to run a local model with the bundled runtime.";

/** A URL for display: no credentials, no query. */
export function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "(invalid URL)";
  }
}

export async function setupModels(options: ModelSetupOptions): Promise<ModelSetup> {
  const url =
    options.modelFile !== null ? null : (options.endpoint ?? nonEmpty(options.env.DAWG_ENDPOINT));
  if (options.modelFile === null && url === null) {
    throw new ModelSetupError("usage", NO_MODEL_MESSAGE);
  }
  // Started first and never waited for: it loads while the model does (or while the server is
  // asked), and side requests use it from the moment it is ready.
  const helper = await startHelper(options);
  try {
    return options.modelFile !== null
      ? await setupModelFile(options, options.modelFile, helper)
      : await setupEndpoint(options, url as string, helper);
  } catch (error) {
    await helper?.close();
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// The helper model
// ---------------------------------------------------------------------------------------------

interface HelperRuntime {
  /** Where side requests go while the helper is ready; null while it starts, restarts or failed. */
  route(): SideRoute | null;
  endpoint(): Endpoint | null;
  /** Added (round 7 follow-up): settles true once it is ready, false when it fails to start. */
  ready: Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Starts the helper model when the app has downloaded it and it is on. Anything in the way (no
 * catalog, no file, no runtime) means no helper: side requests then use the model, as before.
 */
async function startHelper(options: ModelSetupOptions): Promise<HelperRuntime | null> {
  let catalog: Awaited<ReturnType<typeof loadCatalog>>["catalog"];
  try {
    catalog = (await loadCatalog()).catalog;
  } catch {
    return null;
  }
  const home = nonEmpty(options.env.HOME) ?? homedir();
  const found = await findDownloadedHelper({
    catalog,
    hubDir: resolveHubCacheDir(options.env, home),
  });
  if (found === null) return null;
  if (!(await readHelperEnabled(options.dawgHome))) {
    options.log("The helper model is turned off; the model answers titles and page summaries.");
    return null;
  }
  let binary: string;
  try {
    binary = (await resolveRuntimeBinary({ env: options.env })).binary;
  } catch {
    options.log("The bundled runtime is missing, so the helper model cannot run.");
    return null;
  }
  const { slotIds, ...config } = helperRuntimeConfig({
    entry: found.entry,
    modelPath: found.modelPath,
  });
  // Its own supervisor and watchdog: its own port, key file, logs (helper-*.log) and slot.
  const supervisor = new RuntimeSupervisor({
    binary,
    ...config,
    paths: helperPaths(options.dawgHome),
    env: options.env,
  });
  const scheduler = new SlotScheduler(slotIds);
  let client: { endpoint: Endpoint; client: ModelClient } | null = null;
  supervisor.on("ready", (endpoint) =>
    options.log(
      `Helper model ${endpoint.model} ready for side requests, context window ${endpoint.contextWindow} tokens.`,
    ),
  );
  supervisor.on("failure", (error) =>
    options.log(
      `The helper model stopped (${error.message.split("\n")[0]}); the model answers side requests. Its log is in ${supervisor.logPath}.`,
    ),
  );
  // A failure to start is reported by the "failure" event above.
  const ready = supervisor.start().then(
    () => true,
    () => false,
  );
  let stopped: Promise<void> | null = null;
  return {
    route() {
      const endpoint = supervisor.endpoint;
      if (endpoint === undefined) return null;
      // A restart moves it to another port with another key: a new client for the new endpoint.
      if (client?.endpoint !== endpoint) client = { endpoint, client: createModelClient(endpoint) };
      return { client: client.client, scheduler };
    },
    endpoint: () => supervisor.endpoint ?? null,
    ready,
    close() {
      stopped ??= supervisor.stop().catch(() => {});
      return stopped;
    },
  };
}

/** Side requests: the helper while it is ready, else `main`. */
function sideRequests(
  helper: HelperRuntime | null,
  main: SideRoute,
  log: (line: string) => void,
): ModelClient {
  return sideClient({
    routes: async () => ({ helper: helper?.route() ?? null, main }),
    endpoint: () => helper?.endpoint() ?? main.client.endpoint,
    onFallback: (problem) =>
      log(`The helper model did not answer (${problem}); the model answered this side request.`),
  });
}

function nonEmpty(value: string | undefined): string | null {
  return value === undefined || value.trim() === "" ? null : value.trim();
}

// ---------------------------------------------------------------------------------------------
// A remote endpoint
// ---------------------------------------------------------------------------------------------

async function listServer(url: string, apiKey: string | undefined): Promise<DiscoveredServer> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("scheme");
  } catch {
    throw new ModelSetupError("usage", `--endpoint must be an http:// or https:// URL.`);
  }
  let result = await connectRemote({ url, ...(apiKey === undefined ? {} : { apiKey }) });
  // A root given without its /v1 segment is the commonest slip; try once with it.
  if (!result.ok && !/\/v1\/?$/.test(new URL(url).pathname)) {
    const withV1 = `${url.replace(/\/+$/, "")}/v1`;
    const retry = await connectRemote({ url: withV1, ...(apiKey === undefined ? {} : { apiKey }) });
    if (retry.ok) result = retry;
  }
  if (!result.ok) {
    const status = result.status === undefined ? "" : ` (HTTP ${result.status})`;
    const hint =
      result.status === 401 || result.status === 403
        ? apiKey === undefined
          ? " The server wants a key: set DAWG_API_KEY."
          : " The key in DAWG_API_KEY was refused."
        : "";
    throw new ModelSetupError(
      "model",
      `Could not list the models at ${safeUrl(url)}${status}: ${result.error}.${hint}`,
    );
  }
  return result.server;
}

function pickModel(server: DiscoveredServer, wanted: string | null): DiscoveredModel {
  const ids = server.models.map((m) => m.id);
  if (wanted !== null) {
    const found =
      server.models.find((m) => m.id === wanted) ??
      server.models.find((m) => m.id.toLowerCase() === wanted.toLowerCase());
    if (found !== undefined) return found;
    throw new ModelSetupError(
      "usage",
      `The endpoint has no model "${wanted}". It serves: ${preview(ids)}.`,
    );
  }
  const only = server.models.length === 1 ? server.models[0] : undefined;
  const loaded = server.models.filter((m) => m.loaded === true);
  const chosen = only ?? (loaded.length === 1 ? loaded[0] : undefined);
  if (chosen !== undefined) return chosen;
  throw new ModelSetupError(
    "usage",
    `The endpoint serves ${server.models.length} models; choose one with --model: ${preview(ids)}.`,
  );
}

function preview(ids: readonly string[]): string {
  return ids.length <= 12
    ? ids.join(", ")
    : `${ids.slice(0, 12).join(", ")} and ${ids.length - 12} more`;
}

/**
 * When a generic OpenAI listing gave no context window, the server may be Ollama or LM Studio,
 * whose own APIs report the window the model is actually loaded with.
 */
async function refine(
  server: DiscoveredServer,
  model: DiscoveredModel,
  apiKey: string | undefined,
): Promise<{ server: DiscoveredServer; model: DiscoveredModel }> {
  if (model.contextSource !== "fallback") return { server, model };
  const url = new URL(server.baseUrl);
  if (url.protocol !== "http:") return { server, model };
  const probe = { host: url.hostname, port: Number(url.port || 80), timeoutMs: 1_500 };
  for (const found of [await probeOllama(probe), await probeLmStudio(probe)]) {
    const match = found?.models.find((m) => m.id === model.id);
    if (found !== null && found !== undefined && match !== undefined) {
      return {
        server: { ...found, ...(apiKey === undefined ? {} : { apiKey }) },
        model: match,
      };
    }
  }
  return { server, model };
}

/** Template facts a llama-server reports in `/props`; nothing for other servers. */
async function templateFacts(
  server: DiscoveredServer,
  apiKey: string | undefined,
): Promise<Endpoint["template"] | undefined> {
  if (server.kind !== "remote") return undefined;
  const props = await requestJson(`${server.baseUrl.replace(/\/v1$/, "")}/props`, {
    ...(apiKey === undefined ? {} : { apiKey }),
    timeoutMs: 5_000,
  });
  if (!props.ok || typeof props.data !== "object" || props.data === null) return undefined;
  const caps = (props.data as { chat_template_caps?: unknown }).chat_template_caps;
  if (typeof caps !== "object" || caps === null) return undefined;
  const c = caps as { supports_parallel_tool_calls?: unknown; reasoning_effort_levels?: unknown };
  const levels = Array.isArray(c.reasoning_effort_levels)
    ? c.reasoning_effort_levels.filter((l): l is string => typeof l === "string")
    : [];
  return {
    parallelToolCalls: c.supports_parallel_tool_calls === true,
    reasoningEffortLevels: levels,
  };
}

async function endpointFor(
  url: string,
  wanted: string | null,
  apiKey: string | undefined,
): Promise<Endpoint> {
  const listed = await listServer(url, apiKey);
  const picked = pickModel(listed, wanted);
  const { server, model } = await refine(listed, picked, apiKey);
  const endpoint = toEndpoint(server, model.id);
  if (apiKey !== undefined) endpoint.apiKey = apiKey;
  const template = await templateFacts(server, apiKey);
  if (template !== undefined) endpoint.template = template;
  return endpoint;
}

async function setupEndpoint(
  options: ModelSetupOptions,
  url: string,
  helper: HelperRuntime | null,
): Promise<ModelSetup> {
  const apiKey = nonEmpty(options.env.DAWG_API_KEY) ?? undefined;
  const first = await endpointFor(url, options.model, apiKey);
  if (options.log !== undefined) {
    options.log(
      `Model ${first.model} on ${first.kind} endpoint ${safeUrl(first.baseUrl)}, context window ${first.contextWindow} tokens.`,
    );
  }
  const endpoints = new Map<string, Endpoint>([[first.model, first]]);
  const connections = new Map<string, Promise<ModelConnection>>();
  // No slot pool: the server's slots are not ours to schedule (other programs may use them), so
  // requests go out at once and the server orders them. Side requests go to the helper model
  // when there is one, else to the server too.
  const connectionFor = (endpoint: Endpoint): ModelConnection => {
    const client = createModelClient(endpoint);
    return { client, utility: { client: sideRequests(helper, { client }, options.log) } };
  };
  connections.set(first.model, Promise.resolve(connectionFor(first)));
  return {
    defaultModel: first.model,
    provider: {
      connect(modelId) {
        const id = modelId ?? first.model;
        let pending = connections.get(id);
        if (pending === undefined) {
          pending = endpointFor(url, id, apiKey).then(
            (endpoint) => {
              endpoints.set(endpoint.model, endpoint);
              return connectionFor(endpoint);
            },
            (error) => {
              connections.delete(id);
              throw new RuntimeError(
                "InvalidState",
                error instanceof ModelSetupError ? error.message : `Could not use model "${id}".`,
              );
            },
          );
          connections.set(id, pending);
        }
        return pending;
      },
    },
    describe(modelId) {
      const endpoint = endpoints.get(modelId);
      return endpoint === undefined
        ? null
        : { kind: endpoint.kind, url: safeUrl(endpoint.baseUrl) };
    },
    // Every model the endpoint lists: `connect` takes any of them.
    available: async () =>
      (await listServer(url, apiKey)).models.map((m) => ({
        id: m.id,
        contextWindow: m.contextWindow,
        vision: m.capabilities.vision,
      })),
    close: async () => {
      await helper?.close();
    },
    helperReady: () => helper?.ready ?? Promise.resolve(false),
  };
}

// ---------------------------------------------------------------------------------------------
// A local model file, run by the bundled runtime
// ---------------------------------------------------------------------------------------------

async function setupModelFile(
  options: ModelSetupOptions,
  file: string,
  helper: HelperRuntime | null,
): Promise<ModelSetup> {
  const modelPath = path.resolve(file);
  const info = await stat(modelPath).catch(() => null);
  if (info === null || !info.isFile()) {
    throw new ModelSetupError("usage", `--model-file: ${modelPath} is not a file.`);
  }
  let binary: string;
  try {
    binary = (await resolveRuntimeBinary({ env: options.env })).binary;
  } catch (error) {
    if (error instanceof SupervisorError) {
      throw new ModelSetupError(
        "usage",
        "The bundled runtime (llama-server) has not been fetched. From the repository root run " +
          "`pnpm fetch-runtime` (or `node scripts/fetch-runtime.ts`), or point DAWG_RUNTIME_BIN " +
          "at a llama-server binary.",
      );
    }
    throw error;
  }
  const window = options.contextSize ?? DEFAULT_CONTEXT_SIZE;
  const alias = options.model ?? path.basename(modelPath).replace(/\.gguf$/i, "");
  // Two slots on one shared cache: conversations get the whole window, side requests (titles)
  // a small reserve beside it, so they never evict a conversation's cache. The real per-slot
  // window is read back from /props.
  const layout = twoSlotLayout(window);
  const supervisor = new RuntimeSupervisor({
    binary,
    model: { path: modelPath },
    contextSize: layout.contextSize,
    slots: layout.slots,
    settings: {
      cacheRamMiB: 4096,
      ctxCheckpoints: 8,
      checkpointMinStep: 256,
      ...layout.settings,
      alias,
    },
    paths: {
      slotSaveDir: savedStartsDir(options.dawgHome),
      logDir: path.join(options.dawgHome, "logs"),
    },
  });
  let stopped: Promise<void> | null = null;
  const close = () => {
    stopped ??= Promise.all([supervisor.stop().catch(() => {}), helper?.close()]).then(() => {});
    return stopped;
  };
  options.log(`Starting the bundled runtime with ${path.basename(modelPath)}...`);
  let endpoint: Endpoint;
  try {
    endpoint = await supervisor.start();
  } catch (error) {
    await close();
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new ModelSetupError(
      "model",
      `The bundled runtime did not start: ${reason}. Its log is in ${supervisor.logPath}.`,
    );
  }
  options.log(
    `Model ${endpoint.model} ready on the bundled runtime, context window ${endpoint.contextWindow} tokens.`,
  );
  const client = createModelClient(endpoint);
  // Every session gets this same pool, so the engine schedules it: sessions running at once take
  // turns on the conversation slot, and the one waiting shows as queued. One conversation slot
  // keeps each session's whole window and gives a running turn the full speed of the machine.
  // Side requests go to the helper model when it is ready, else to the side slot.
  const connection: ModelConnection = {
    client,
    pool: { slots: [...layout.slotIds.conversation] },
    utility: {
      client: sideRequests(
        helper,
        { client, scheduler: new SlotScheduler(layout.slotIds.utility) },
        options.log,
      ),
    },
    // Asked for at each request: a server that crashed and was started again has empty slots.
    ...(savedStartsEnabled(options.env)
      ? { starts: { prepare: async (request) => supervisor.startStore().prepare(request) } }
      : {}),
  };
  return {
    defaultModel: endpoint.model,
    provider: {
      async connect(modelId) {
        if (modelId !== null && modelId !== endpoint.model) {
          throw new RuntimeError(
            "InvalidState",
            `Only ${endpoint.model} is loaded; start dawg with another --model-file to use a different model.`,
          );
        }
        return connection;
      },
    },
    describe: () => ({ kind: "bundled", url: safeUrl(endpoint.baseUrl) }),
    available: async () => [
      {
        id: endpoint.model,
        contextWindow: endpoint.contextWindow,
        vision: endpoint.capabilities.vision,
      },
    ],
    close,
    helperReady: () => helper?.ready ?? Promise.resolve(false),
  };
}
