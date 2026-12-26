/**
 * Builds the engine for one `dawg` process and connects to it through the protocol, exactly as
 * the app will: a protocol client and the engine host joined by an in-memory transport.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { SettingsFlags } from "@dawg/compat";
import {
  type CallbackHook,
  createCredentialStore,
  createEngine,
  createEngineHost,
  createTrustStore,
  type Engine,
  type EngineHost,
  getModelProfile,
  type PromptAssembler,
  resolveDawgHome,
  type SearchProvider,
} from "@dawg/engine";
import {
  type Client,
  type ClientCapabilities,
  createClient,
  createMemoryTransportPair,
} from "@dawg/protocol";
import type { CliOptions } from "./args.ts";
import type { ModelSetup } from "./models.ts";
import { profileIdForModel } from "./profiles.ts";

export function cliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export interface Paths {
  homeDir: string;
  /** The data root: `$DAWG_HOME`, else `~/.dawg`. */
  dawgHome: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv): Paths {
  const homeDir = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  return { homeDir, dawgHome: resolveDawgHome({ env, homeDir }) };
}

export function settingsFlagsFrom(options: CliOptions): SettingsFlags {
  const flags: SettingsFlags = {};
  if (options.allowedTools.length > 0) flags.allowedTools = options.allowedTools;
  if (options.disallowedTools.length > 0) flags.disallowedTools = options.disallowedTools;
  if (options.permissionMode !== null) flags.permissionMode = options.permissionMode;
  if (options.addDirs.length > 0) flags.addDirs = options.addDirs;
  if (options.sandbox) flags.sandbox = true;
  return flags;
}

export function buildEngine(input: {
  options: CliOptions;
  paths: Paths;
  models: ModelSetup;
  generateTitles: boolean;
  /** Round 5: run the settings' status line command. Default true; `-p` runs leave it off. */
  statusLine?: boolean;
  /**
   * Round 6: scheduled prompts, loops and monitors' idle turns. Default true; `-p` runs turn them
   * off, since nothing may fire after the run ends.
   */
  scheduling?: boolean;
  /** The search service WebSearch uses (`searchFromEnvironment`), or none. */
  search?: SearchProvider | null;
  /** The environment: `DAWG_CREDENTIAL_STORE` picks where MCP sign-ins are kept. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Added (Phase 5, round 7): what writes the model's instructions, for `@dawg/sdk`'s
   * `systemPrompt`. Default the engine's own.
   */
  assembler?: PromptAssembler;
  /**
   * Added (Phase 5, round 7): the settings flags, when they are more than `options` give
   * (`@dawg/sdk` turns bypassPermissions mode off). Default `settingsFlagsFrom(options)`.
   */
  settingsFlags?: SettingsFlags;
  /** Added (round 7 follow-up): `@dawg/sdk`'s hook callbacks, for every session. Default none. */
  callbackHooks?: readonly CallbackHook[];
  /** Added (round 8): `@dawg/sdk`'s `skills`, the main sessions' only skills. Default all. */
  skillNames?: readonly string[];
  /** Added (round 8): skills' `!` commands do not run (`@dawg/sdk`'s `tools` without Bash). */
  noSkillShell?: boolean;
  /** Added (Phase 6, milestone 16): the runner's options, for `dawg dawgs host`. */
  dawgRuns?: Parameters<typeof createEngine>[0]["dawgRuns"];
}): Engine {
  const { options, paths, models } = input;
  const search = input.search ?? null;
  return createEngine({
    storeRoot: paths.dawgHome,
    homeDir: paths.homeDir,
    models: models.provider,
    profile: (endpoint) => getModelProfile(profileIdForModel(endpoint.model)),
    settingsFlags: input.settingsFlags ?? settingsFlagsFrom(options),
    generateTitles: input.generateTitles,
    statusLine: input.statusLine ?? true,
    scheduling: input.scheduling ?? true,
    webSearch: () => search,
    // Consent for project-supplied code, shared with the app through the data root.
    trust: createTrustStore({ storeRoot: paths.dawgHome, homeDir: paths.homeDir }),
    // The project's memory folder, shared with the app through the data root.
    autoMemory: true,
    // MCP sign-ins: the Keychain on macOS, shared with the app (DAWG_CREDENTIAL_STORE picks).
    mcp: {
      credentials: createCredentialStore({
        dataRoot: paths.dawgHome,
        env: input.env ?? process.env,
      }),
    },
    // Round 9: plugins' sensitive values, kept the same way (DAWG_CREDENTIAL_STORE picks).
    plugins: { env: input.env ?? process.env },
    // `--prompt-set`; without it the engine goes by DAWG_PROMPT_SET, then the model's profile.
    ...(options.promptSet == null ? {} : { promptSet: options.promptSet }),
    // `--project-text`, likewise, with DAWG_PROJECT_TEXT.
    ...(options.projectText == null ? {} : { projectText: options.projectText }),
    ...(options.maxTurns === null ? {} : { limits: { maxRequestsPerTurn: options.maxTurns } }),
    ...(input.assembler === undefined ? {} : { assembler: input.assembler }),
    ...(input.callbackHooks === undefined ? {} : { callbackHooks: input.callbackHooks }),
    ...(input.skillNames === undefined ? {} : { skillNames: input.skillNames }),
    ...(input.noSkillShell === true ? { noSkillShell: true } : {}),
    ...(input.dawgRuns === undefined ? {} : { dawgRuns: input.dawgRuns }),
  });
}

export interface InProcess {
  client: Client;
  host: EngineHost;
}

/** A protocol client talking to a host on `engine` in this process. */
export async function connectInProcess(input: {
  engine: Engine;
  options: CliOptions;
  paths: Paths;
  models: ModelSetup;
  capabilities: ClientCapabilities;
  onProblem: (message: string) => void;
}): Promise<InProcess> {
  const [clientEnd, engineEnd] = createMemoryTransportPair();
  const host = createEngineHost(input.engine, engineEnd, {
    engineInfo: { name: "dawg", version: cliVersion() },
    homeDir: input.paths.homeDir,
    settingsFlags: settingsFlagsFrom(input.options),
    describeEndpoint: (session) => input.models.describe(session.modelInfo().id),
    // Nothing outlives this process: a turn left running when the connection closes is stopped.
    detachGraceMs: 0,
    onProblem: (p) => input.onProblem(`${p.kind}: ${p.message}`),
  });
  // Turns can wait on the person for as long as they like; requests are answered promptly.
  const client = createClient(clientEnd, {
    timeoutMs: 0,
    onProblem: (p) => input.onProblem(`${p.kind}: ${p.message}`),
  });
  await client.initialize({
    client: { name: "dawg-cli", version: cliVersion() },
    capabilities: input.capabilities,
  });
  return { client, host };
}
