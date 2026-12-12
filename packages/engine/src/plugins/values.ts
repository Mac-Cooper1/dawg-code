/**
 * Round 9: where the values a plugin asks for are kept (its `userConfig`, and each MCP bundle's
 * `user_config`), and how they are set.
 *
 * - Values that are not sensitive: dawg's own `<data root>/plugins/config.json` (read by
 *   @dawg/compat's `readSavedPluginConfigs`), with the names (never the values) of the sensitive
 *   ones that are set.
 * - Sensitive values: dawg's credential store, chosen as MCP sign-ins' is (../mcp/credentials.ts):
 *   the Keychain on this Mac, `DAWG_CREDENTIAL_STORE=file` (`<data root>/plugin-secrets.json`,
 *   readable only by the person) or `memory`; memory under Vitest unless a test picks one. One
 *   Keychain item per plugin, its values deflated and base64-encoded, given to `security` on
 *   stdin, never on a command line.
 *
 * Nothing here is written under `.claude/` or into settings or project files, and no value is
 * logged or sent in an event: `plugins.config` says only whether a sensitive value is set.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  checkUserConfigValue,
  emptySavedConfig,
  ownValue,
  type PluginSecrets,
  pluginConfigFile,
  readSavedPluginConfigs,
  type SavedPluginConfig,
  type UserConfigOption,
  type UserConfigValue,
} from "@dawg/compat";
import { runSecurity, type SecurityRunner } from "../mcp/credentials.ts";

export const PLUGIN_SECRETS_FILE = "plugin-secrets.json";

export interface PluginSecretStore {
  readonly kind: "memory" | "file" | "keychain";
  get(id: string): Promise<PluginSecrets>;
  set(id: string, secrets: PluginSecrets): Promise<void>;
  delete(id: string): Promise<void>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && key !== "__proto__") out[key] = item;
  }
  return out;
}

function parseSecrets(value: unknown): PluginSecrets {
  const out: PluginSecrets = { options: {}, mcpServers: {} };
  if (!isObject(value)) return out;
  out.options = stringMap(value.options);
  if (isObject(value.mcpServers)) {
    for (const [name, server] of Object.entries(value.mcpServers)) {
      if (name !== "__proto__") out.mcpServers[name] = stringMap(server);
    }
  }
  return out;
}

function isEmpty(secrets: PluginSecrets): boolean {
  return (
    Object.keys(secrets.options).length === 0 &&
    Object.values(secrets.mcpServers).every((server) => Object.keys(server).length === 0)
  );
}

/** Writes `text` beside `file` and renames it into place, readable only by the person. */
async function writePrivate(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, file);
    await chmod(file, 0o600).catch(() => {});
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** One step at a time, so two saves never interleave. */
class Queue {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(step: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(step);
    this.#tail = next.catch(() => {});
    return next;
  }
}

export class MemoryPluginSecretStore implements PluginSecretStore {
  readonly kind = "memory" as const;
  readonly #items = new Map<string, PluginSecrets>();
  async get(id: string): Promise<PluginSecrets> {
    return structuredClone(this.#items.get(id) ?? { options: {}, mcpServers: {} });
  }
  async set(id: string, secrets: PluginSecrets): Promise<void> {
    if (isEmpty(secrets)) this.#items.delete(id);
    else this.#items.set(id, structuredClone(secrets));
  }
  async delete(id: string): Promise<void> {
    this.#items.delete(id);
  }
}

/** `<data root>/plugin-secrets.json`, mode 0600: for tests and machines without a Keychain. */
export class FilePluginSecretStore implements PluginSecretStore {
  readonly kind = "file" as const;
  readonly file: string;
  readonly #queue = new Queue();
  constructor(dataRoot: string) {
    this.file = path.join(dataRoot, PLUGIN_SECRETS_FILE);
  }
  async #read(): Promise<Record<string, unknown>> {
    try {
      const data: unknown = JSON.parse(await readFile(this.file, "utf8"));
      return isObject(data) && isObject(data.plugins) ? data.plugins : {};
    } catch {
      return {};
    }
  }
  get(id: string): Promise<PluginSecrets> {
    return this.#queue.run(async () => parseSecrets((await this.#read())[id]));
  }
  set(id: string, secrets: PluginSecrets): Promise<void> {
    return this.#queue.run(async () => {
      const plugins = await this.#read();
      if (isEmpty(secrets)) delete plugins[id];
      else plugins[id] = secrets;
      await writePrivate(this.file, `${JSON.stringify({ version: 1, plugins }, null, 2)}\n`);
    });
  }
  delete(id: string): Promise<void> {
    return this.set(id, { options: {}, mcpServers: {} });
  }
}

/** `security`'s exit status when the item is not there. */
const ITEM_NOT_FOUND = 44;
/** `security -i` cuts lines past 4,095 characters, so one item holds at most this much. */
const MAX_ITEM_CHARS = 3_900;

export class KeychainPluginSecretStore implements PluginSecretStore {
  readonly kind = "keychain" as const;
  readonly service: string;
  readonly #run: SecurityRunner;
  readonly #queue = new Queue();
  constructor(options: { dataRoot: string; run?: SecurityRunner }) {
    const hash = createHash("sha256").update(path.resolve(options.dataRoot)).digest("hex");
    this.service = `dawg-code.plugins.${hash.slice(0, 10)}`;
    this.#run = options.run ?? runSecurity;
  }
  /** Readable in Keychain Access, unique through the hash. */
  #account(id: string): string {
    const word = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60) || "_";
    return `${word}.${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
  }
  get(id: string): Promise<PluginSecrets> {
    return this.#queue.run(async () => {
      const result = await this.#run(
        ["find-generic-password", "-s", this.service, "-a", this.#account(id), "-w"],
        null,
      );
      if (result.code === ITEM_NOT_FOUND) return { options: {}, mcpServers: {} };
      if (result.code !== 0) throw new Error("Could not read the plugin's values in the Keychain.");
      try {
        const text = result.stdout.replace(/\r?\n$/, "");
        return parseSecrets(JSON.parse(inflateRawSync(Buffer.from(text, "base64")).toString()));
      } catch {
        return { options: {}, mcpServers: {} };
      }
    });
  }
  set(id: string, secrets: PluginSecrets): Promise<void> {
    return this.#queue.run(async () => {
      const account = this.#account(id);
      if (isEmpty(secrets)) {
        const result = await this.#run(
          ["delete-generic-password", "-s", this.service, "-a", account],
          null,
        );
        if (result.code !== 0 && result.code !== ITEM_NOT_FOUND) {
          throw new Error("Could not remove the plugin's values from the Keychain.");
        }
        return;
      }
      const data = deflateRawSync(Buffer.from(JSON.stringify(secrets))).toString("base64");
      if (data.length > MAX_ITEM_CHARS) {
        throw new Error("The plugin's sensitive values are too long to keep in the Keychain.");
      }
      // Base64 and the names hold no blanks or quotes, so the line is read as written.
      const line = `add-generic-password -U -s ${this.service} -a ${account} -w ${data}\n`;
      const result = await this.#run(["-i"], line);
      if (result.code !== 0) throw new Error("Could not save the plugin's values in the Keychain.");
    });
  }
  delete(id: string): Promise<void> {
    return this.set(id, { options: {}, mcpServers: {} });
  }
}

/** The store for this process, chosen as MCP sign-ins' is (`DAWG_CREDENTIAL_STORE`). */
export function createPluginSecretStore(options: {
  dataRoot: string;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  run?: SecurityRunner;
}): PluginSecretStore {
  const env = options.env ?? process.env;
  const choice = (env.DAWG_CREDENTIAL_STORE ?? "").trim().toLowerCase();
  const keychain = () =>
    new KeychainPluginSecretStore({
      dataRoot: options.dataRoot,
      ...(options.run === undefined ? {} : { run: options.run }),
    });
  if (choice === "memory") return new MemoryPluginSecretStore();
  if (choice === "file") return new FilePluginSecretStore(options.dataRoot);
  if (choice === "keychain") return keychain();
  if (env.VITEST !== undefined && options.run === undefined) return new MemoryPluginSecretStore();
  return (options.platform ?? process.platform) === "darwin"
    ? keychain()
    : new FilePluginSecretStore(options.dataRoot);
}

/** A change to one group of values: the plugin's own (`server` absent), or one bundle's. */
export interface ValuesChange {
  server?: string;
  values: Readonly<Record<string, unknown>>;
  clear?: readonly string[];
}

export class PluginValueError extends Error {
  override name = "PluginValueError";
}

/** The saved values and the secret store, together. */
export class PluginValues {
  readonly secrets: PluginSecretStore;
  readonly #storeRoot: string;
  readonly #queue = new Queue();

  constructor(options: { storeRoot: string; secrets: PluginSecretStore }) {
    this.#storeRoot = options.storeRoot;
    this.secrets = options.secrets;
  }

  async saved(): Promise<Map<string, SavedPluginConfig>> {
    return readSavedPluginConfigs(this.#storeRoot);
  }

  /**
   * Sets values of `id`, checked against `options` (the group's schema). Unknown keys are
   * refused; a sensitive value goes to the secret store and only its name to the file.
   */
  set(id: string, options: readonly UserConfigOption[], change: ValuesChange): Promise<void> {
    return this.#queue.run(async () => {
      const byKey = new Map(options.map((option) => [option.key, option]));
      const checked: [UserConfigOption, UserConfigValue][] = [];
      for (const [key, value] of Object.entries(change.values)) {
        const option = byKey.get(key);
        if (option === undefined) throw new PluginValueError(`It asks for no value named ${key}.`);
        const result = checkUserConfigValue(option, value);
        if (!result.ok) throw new PluginValueError(result.problem);
        checked.push([option, result.value]);
      }
      for (const key of change.clear ?? []) {
        if (!byKey.has(key)) throw new PluginValueError(`It asks for no value named ${key}.`);
      }
      const all = await this.saved();
      const plugin = all.get(id) ?? emptySavedConfig();
      const group =
        change.server === undefined
          ? plugin
          : (ownValue(plugin.mcpServers, change.server) ?? { options: {}, sensitive: [] });
      const secrets = await this.secrets.get(id);
      const secretGroup =
        change.server === undefined
          ? secrets.options
          : (ownValue(secrets.mcpServers, change.server) ?? {});
      for (const key of change.clear ?? []) {
        delete group.options[key];
        delete secretGroup[key];
        group.sensitive = group.sensitive.filter((k) => k !== key);
      }
      for (const [option, value] of checked) {
        if (option.sensitive) {
          secretGroup[option.key] = Array.isArray(value) ? value.join("\n") : String(value);
          if (!group.sensitive.includes(option.key)) group.sensitive.push(option.key);
          delete group.options[option.key];
        } else {
          group.options[option.key] = value;
        }
      }
      if (change.server !== undefined) {
        plugin.mcpServers[change.server] = group;
        secrets.mcpServers[change.server] = secretGroup;
      }
      // The secret store first: a value is marked set only once it is kept.
      await this.secrets.set(id, secrets);
      all.set(id, plugin);
      await this.#writeSaved(all);
    });
  }

  /** Forgets every value of `id` (when it is uninstalled). */
  remove(id: string): Promise<void> {
    return this.#queue.run(async () => {
      await this.secrets.delete(id);
      const all = await this.saved();
      if (all.delete(id)) await this.#writeSaved(all);
    });
  }

  async #writeSaved(all: Map<string, SavedPluginConfig>): Promise<void> {
    const plugins = Object.fromEntries([...all].sort(([a], [b]) => (a < b ? -1 : 1)));
    await writePrivate(
      pluginConfigFile(this.#storeRoot),
      `${JSON.stringify({ version: 1, plugins }, null, 2)}\n`,
    );
  }
}
