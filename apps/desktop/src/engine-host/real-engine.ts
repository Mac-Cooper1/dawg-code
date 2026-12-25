/**
 * The real engine (`@dawg/engine`) behind the engine host. One engine for the host's life; each
 * window's port gets its own protocol host (`createEngineHost`) on it. Models come from main
 * through the parent port (`model-provider.ts`).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  createCredentialStore,
  createEngine,
  createEngineHost,
  createSearchProvider,
  createTrustStore,
  type Engine,
  type SearchProvider,
} from "@dawg/engine";
import { savedStartsDir, savedStartsEnabled } from "@dawg/models";
import type { Transport } from "@dawg/protocol";
import type { HostToMain, WebSearchConfig } from "../shared/engine-host-messages.ts";
import { createDawgTrash } from "./dawg-trash.ts";
import type { HostedEngine } from "./engine.ts";
import {
  createParentModelProvider,
  type ModelMessage,
  type ParentModelProvider,
  type ParentModelProviderOptions,
} from "./model-provider.ts";
import { profileFor } from "./profiles.ts";

/** What `initialize` reports. */
export const ENGINE_INFO = { name: "dawg", version: "0.0.0" };

export interface RealEngineConfig {
  /** The data root (DAWG_HOME): sessions, plans, logs. */
  dataRoot: string;
  homeDir: string;
  /** The bundled ripgrep, or null to look one up (DAWG_RG_PATH, the checkout's copy, PATH). */
  ripgrepPath: string | null;
  /** Posts a message to main. */
  send(message: HostToMain): void;
  log(message: string): void;
  /** For tests: how long to wait for main to grant a model. */
  grantTimeoutMs?: number;
  /** For tests: how long a turn left running by a closed window goes on. Default 10 minutes. */
  detachGraceMs?: number;
  /** For tests: the client for a granted endpoint. Default `createModelClient`. */
  createClient?: ParentModelProviderOptions["createClient"];
}

export interface RealHostedEngine extends HostedEngine {
  readonly kind: "real";
  readonly engine: Engine;
  readonly models: ParentModelProvider;
  receive(message: ModelMessage): void;
  /** The search service WebSearch uses now (main's latest `web-config`), or null. */
  readonly search: SearchProvider | null;
}

/** Throws when the engine cannot start (the data root cannot be created, for one). */
export function createRealEngine(config: RealEngineConfig): RealHostedEngine {
  try {
    mkdirSync(config.dataRoot, { recursive: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The data folder ${config.dataRoot} cannot be created (${reason})`);
  }
  const models = createParentModelProvider({
    send: config.send,
    log: config.log,
    // Main hands the runtime the same folder of the same data root (main/models/runtime.ts).
    ...(savedStartsEnabled(process.env) ? { slotSaveDir: savedStartsDir(config.dataRoot) } : {}),
    ...(config.grantTimeoutMs === undefined ? {} : { grantTimeoutMs: config.grantTimeoutMs }),
    ...(config.createClient === undefined ? {} : { createClient: config.createClient }),
  });
  // Main sends the search service before any window connects, and again on every change.
  let search: SearchProvider | null = null;
  const applySearch = (next: WebSearchConfig | null) => {
    try {
      search = next === null ? null : createSearchProvider(next);
      config.log(search === null ? "Web search is off." : `Web search uses ${search.label}.`);
    } catch (error) {
      search = null;
      config.log(`Web search is off: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const dawgTrash = createDawgTrash(config.send);
  const engine = createEngine({
    // Phase 6: in the app a deleted dawg goes to the Trash, through main.
    takeDawgAway: (dawgId) => dawgTrash.take(dawgId),
    webSearch: () => search,
    storeRoot: config.dataRoot,
    homeDir: config.homeDir,
    models,
    // `endpoint.model` is the model id here (see model-provider.ts).
    profile: (endpoint) =>
      profileFor({
        modelId: endpoint.model,
        serverName: models.serverName(endpoint.model),
        catalogProfile: models.catalogProfile(endpoint.model),
      }),
    ripgrepPath: config.ripgrepPath,
    // Consent for the code projects (and Claude Code's own settings) supply, kept in the data
    // root: hooks run only once the person approves them (Phase 4, principle 3).
    trust: createTrustStore({ storeRoot: config.dataRoot, homeDir: config.homeDir }),
    // Auto memory: the project's memory folder, MEMORY.md in the prompt (Phase 4, "Memory").
    autoMemory: true,
    // MCP sign-ins: the Keychain on macOS, shared with the command line through the data root's
    // service name (DAWG_CREDENTIAL_STORE=file or memory chooses otherwise; tests set file).
    mcp: { credentials: createCredentialStore({ dataRoot: config.dataRoot }) },
    // Phase 6, milestone 16: the app says it is the app in `dawgs/host.lock`.
    dawgRuns: { host: "app" },
  });
  // Phase 6, milestone 12: the app runs the dawgs' inboxes, with or without a window open.
  // Milestone 16: once it holds the dawgs' host lock, or takes it over from a terminal.
  engine.runner.start();
  let disposed: Promise<void> | null = null;
  return {
    kind: "real",
    engine,
    models,
    connect(transport: Transport) {
      createEngineHost(engine, transport, {
        engineInfo: ENGINE_INFO,
        homeDir: config.homeDir,
        describeEndpoint: (session) => models.describe(session.modelInfo().id),
        // The default grace keeps a turn going when its window closes: reopening takes it over.
        ...(config.detachGraceMs === undefined ? {} : { detachGraceMs: config.detachGraceMs }),
        onProblem: (problem) => config.log(`Protocol ${problem.kind}: ${problem.message}`),
      });
    },
    receive: (message) => {
      // Phase 6, milestone 16: the Mac on battery with "Pause on battery" on holds new runs.
      if (message.type === "dawg-hold") engine.runner.holdForBattery(message.battery);
      else if (message.type === "web-config") applySearch(message.search);
      else if (message.type === "dawg-trashed") dawgTrash.receive(message);
      else models.receive(message);
    },
    stopRuns: () => engine.runner.stopRuns(),
    get search() {
      return search;
    },
    dispose() {
      // Sessions first: their turns are interrupted, so nothing waits on main any more.
      disposed ??= engine.close().finally(() => models.close());
      return disposed;
    },
  };
}

/**
 * Round 8: the workflow interpreter's thread, built beside the engine host from the engine's
 * `workflows/worker.ts` (a second entry of the main build), as the watchdog is.
 */
export function appWorkflowWorker(mainDir: string): string {
  return path.join(mainDir, "workflow-worker.js");
}

/**
 * Round 8: structured output's checker worker, built beside the engine host
 * (electron.vite.config.ts's "structured-output-worker" entry), since the engine's own code is in
 * a shared chunk where the worker's file is not.
 */
export function outputCheckWorkerPath(mainDir: string): string {
  return path.join(mainDir, "structured-output-worker.js");
}

/** The bundled ripgrep in the app's resources folder: `bin/<platform>-<arch>/rg`. */
export function bundledRipgrepPath(resourcesDir: string): string {
  return path.join(resourcesDir, "bin", `${process.platform}-${process.arch}`, "rg");
}
