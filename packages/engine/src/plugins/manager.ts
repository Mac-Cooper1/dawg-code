/**
 * Installing and managing plugins and marketplaces (Phase 5 spec, "Plugins and marketplaces"),
 * for the protocol's `plugins.*` methods, `/plugin` and `dawg plugin`. Reading a plugin, and which
 * plugins a session gets, is compat's (packages/compat/src/plugins); this writes dawg's own
 * records and copies under `<data root>/plugins`, and `.dawg` settings files. Never Claude
 * Code's files: its installs and marketplaces are read in place.
 *
 * - Preview, then install: `preview` fetches into a staging folder and reads it; `install` moves
 *   exactly that folder into the cache and approves the code the preview showed.
 * - Network only when the person asks: preview (a git source), update, and adding or updating a
 *   marketplace. Never in the background.
 * - Update keeps the enabled state; when the code consent covers changed, it waits for approval
 *   again (compat's resolve.ts withholds it until then).
 */
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  checkUserConfigValue,
  claudePluginsDir,
  configSummary,
  type DawgSettingsScope,
  DIRECT_MARKETPLACE,
  dawgSettingsPath,
  dependencyId,
  dependencyInfo,
  describeMarketplaceSource,
  describePluginSource,
  editDawgSettingsFile,
  INSTALLED_FILE,
  type InstallRecord,
  type InstallSource,
  isSafeName,
  type KnownMarketplace,
  MARKETPLACES_FILE,
  type MarketplaceRead,
  type MarketplaceSource,
  ownValue,
  PLUGIN_BINS_DIR,
  type PluginComponents,
  type PluginRead,
  parseInstallInput,
  parseMarketplaceInput,
  pluginDataDir,
  pluginDataName,
  pluginInfo,
  pluginNameProblem,
  type ResolvedPlugin,
  readInlineOffer,
  readInstalledPlugins,
  readKnownMarketplaces,
  readMarketplace,
  readPlugin,
  readPluginSettings,
  readSettingsMarketplace,
  resolvePlugins,
  SettingsWriteError,
  safeNameFrom,
  shownName,
  splitPluginId,
  type UserConfigOption,
} from "@dawg/compat";
import type {
  MarketplaceEntry,
  MarketplaceInfo,
  PluginConfig,
  PluginDependencyInfo,
  PluginInfo,
  PluginPreview,
  PluginScope,
} from "@dawg/protocol";
import { isDawgFolder } from "../dawgs/coding-refused.ts";
import { RuntimeError } from "../runtime/errors.ts";
import { ensurePluginBin } from "./bin.ts";
import { ensureBundle, fetchNpmPackage, type NpmOptions } from "./fetch-archives.ts";
import { cloneRepository, type GitOptions } from "./git.ts";
import { PluginStore } from "./store.ts";
import {
  createPluginSecretStore,
  PluginValueError,
  PluginValues,
  type ValuesChange,
} from "./values.ts";

export interface PluginManagerOptions {
  homeDir: string;
  storeRoot: string;
  /** For git: its timeout, and the environment it runs in (tests give a temporary HOME). */
  git?: GitOptions;
  now?: () => number;
  /** For marketplaces added from a URL to their marketplace.json. Default the global `fetch`. */
  fetch?: typeof fetch;
  /** Round 9: for npm sources: the program and its environment (tests give a fake `npm`). */
  npm?: NpmOptions;
  /** Round 9: where plugins' values are kept; default dawg's data root and credential store. */
  values?: PluginValues;
  /** Round 9: the PATH a plugin's `bin/` commands are compared with. Default `process.env.PATH`. */
  pathValue?: string;
  /**
   * Review (round 9): told after a plugin is approved, turned on or off, updated, removed or given
   * other values, so what runs from it (language servers) is checked again at once. Awaited; never
   * fails the call.
   */
  changed?: () => Promise<void>;
}

/** A plugin fetched and read, waiting for the person to confirm. */
interface Staged {
  previewId: string;
  /** The staging folder; `plugin` inside it is what gets installed. */
  dir: string;
  root: string;
  /** "name@marketplace": its copy goes to `cache/<marketplace>/<name>/<version>`. */
  id: string;
  marketplace: string;
  source: InstallSource;
  sourceText: string;
  version: string;
  contentHash: string;
  read: PluginRead;
}

/** How long a preview waits to be installed before its files are cleared. */
const PREVIEW_TTL_MS = 60 * 60 * 1000;

function invalid(message: string): RuntimeError {
  return new RuntimeError("InvalidParams", message);
}

function refused(message: string): RuntimeError {
  return new RuntimeError("InvalidState", message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A version as a folder name. */
function versionDir(version: string): string {
  return version.replace(/[^A-Za-z0-9._+-]/g, "-").replace(/^\.+/, "") || "unknown";
}

/** A hash of every file under `dir` (names, bytes, links), `.git` left out. */
export async function treeHash(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (current: string, rel: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true }))
      .filter((entry) => entry.name !== ".git")
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const name = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) hash.update(`link ${name} ${await readlink(full)}\n`);
      else if (entry.isDirectory()) await walk(full, name);
      else if (entry.isFile()) {
        const bytes = await readFile(full);
        hash.update(`file ${name} ${bytes.length}\n`);
        hash.update(bytes);
      }
    }
  };
  await walk(dir, "");
  return `sha256:${hash.digest("hex")}`;
}

/** Whether `child` is `parent` or inside it, by name. */
function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Why the folder at `dir` cannot be copied as a plugin from inside `container`, or null: it is a
 * link, or (once links are followed) it is not inside `container`. A catalogue's relative source
 * and a repository's sub-folder are checked, so neither can bring in a folder from elsewhere on
 * this Mac.
 */
async function folderProblem(dir: string, container: string, what: string): Promise<string | null> {
  try {
    if ((await lstat(dir)).isSymbolicLink())
      return `${what} is a link, which dawg does not follow.`;
    if (!within(await realpath(dir), await realpath(container))) {
      return `${what} leads outside its marketplace or repository.`;
    }
  } catch {
    return `${what} is missing.`;
  }
  return null;
}

/**
 * The name a plugin without a manifest gets from where it comes from: its folder's or its
 * repository's name, made safe ("My Plugin" → "My-Plugin"). The id keeps it, so the plugin keeps
 * its name once installed (its copy then sits in a folder named after its version).
 */
function sourceName(input: InstallSource): string {
  let text: string;
  switch (input.kind) {
    case "directory":
      text = path.basename(input.path);
      break;
    case "github":
      text = input.repo.slice(input.repo.indexOf("/") + 1);
      break;
    case "git":
      text =
        input.url
          .replace(/[#?].*$/, "")
          .replace(/\/+$/, "")
          .split(/[/:]/)
          .pop() ?? "";
      break;
    case "marketplace":
      text = typeof input.entry.name === "string" ? input.entry.name : "";
      break;
  }
  return safeNameFrom(text.replace(/\.git$/i, "")) ?? "plugin";
}

/** Copies a plugin's folder, without `.git`, keeping links as they are. */
async function copyPlugin(from: string, to: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => path.basename(source) !== ".git",
  });
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

const SCOPE_RANK: Record<PluginScope, number> = { local: 3, project: 2, user: 1 };

export class PluginManager {
  readonly store: PluginStore;
  /** Round 9: the values plugins ask for. */
  readonly values: PluginValues;
  readonly #o: PluginManagerOptions;
  readonly #previews = new Map<string, Staged & { createdAt: number }>();

  constructor(options: PluginManagerOptions) {
    this.#o = options;
    this.store = new PluginStore(options.storeRoot);
    this.values =
      options.values ??
      new PluginValues({
        storeRoot: options.storeRoot,
        secrets: createPluginSecretStore({ dataRoot: options.storeRoot }),
      });
  }

  get homeDir(): string {
    return this.#o.homeDir;
  }

  get storeRoot(): string {
    return this.#o.storeRoot;
  }

  #now(): string {
    return new Date((this.#o.now ?? Date.now)()).toISOString();
  }

  /**
   * What a session in `projectDir` gets from the plugins that are on and approved, with the data
   * folders their parts name made first.
   */
  async components(projectDir: string | null, localDir?: string | null): Promise<PluginComponents> {
    const place = this.#place(projectDir);
    const found = await resolvePlugins({
      homeDir: this.#o.homeDir,
      storeRoot: this.#o.storeRoot,
      projectDir: place,
      ...(localDir === undefined || place === null ? {} : { localDir }),
      // Round 9: the sensitive values go into the parts that run, never anywhere they are shown.
      secrets: (id) => this.values.secrets.get(id),
    });
    for (const dir of found.dataDirs) await mkdir(dir, { recursive: true }).catch(() => {});
    // Round 9: MCP bundles are unpacked before their servers start; one that cannot be is left
    // out (its plugin's other parts still run), as a server that fails to start would be.
    const ready = [];
    for (const server of found.mcpServers) {
      if (server.bundle === undefined) {
        ready.push(server);
        continue;
      }
      const id = server.source.plugin ?? "";
      try {
        await ensureBundle(this.#o.storeRoot, id, server.bundle);
        ready.push(server);
      } catch {
        // Settings → Plugins shows the bundle's part; the session goes on without its server.
      }
    }
    found.mcpServers = ready;
    // Round 9 review: the folders of the plugins' listed commands, made before they join PATH.
    // One that cannot be made is left out, as a bundle is.
    found.binDirs = [];
    for (const bin of found.bins) {
      try {
        await ensurePluginBin(this.#o.storeRoot, bin);
        found.binDirs.push(bin.dir);
      } catch {
        // The plugin's commands are not on PATH; its other parts still run.
      }
    }
    return found;
  }

  /**
   * Phase 6, milestone 20: a dawg's folder is no project here. Its settings files are the dawg's to
   * write, or a repository's it cloned, and turning a plugin on there would run the person's own,
   * installed and left off, as theirs; turning one off would end a guard of theirs. So in a dawg's
   * chats the plugins are those the person's own files turn on. Here, so that every caller has it.
   */
  #place(projectDir: string | null): string | null {
    return projectDir !== null && isDawgFolder(this.#o.storeRoot, projectDir) ? null : projectDir;
  }

  /**
   * Round 9: every plugin that applies here, read with the values saved for it. With the store, so
   * the list and the dialog say what a session finds: a value gone from it, or one it cannot read.
   */
  async #resolve(projectDir: string | null): Promise<PluginComponents> {
    return resolvePlugins({
      homeDir: this.#o.homeDir,
      storeRoot: this.#o.storeRoot,
      projectDir: this.#place(projectDir),
      secrets: (id) => this.values.secrets.get(id),
    });
  }

  /** Round 9: for people, the commands of `read`'s `bin/`, noting those already on the PATH. */
  async #commandNotes(read: PluginRead): Promise<string[]> {
    if (read.commands.length === 0) return [];
    const dirs = (this.#o.pathValue ?? process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((dir) => path.isAbsolute(dir));
    const taken: string[] = [];
    for (const name of read.commands) {
      for (const dir of dirs) {
        if ((await stat(path.join(dir, name)).catch(() => null))?.isFile()) {
          taken.push(name);
          break;
        }
      }
    }
    return taken.length === 0
      ? []
      : [
          `You already have ${taken.join(", ")}: yours stay in use, since a plugin's commands come after your own folders on the PATH.`,
        ];
  }

  // -------------------------------------------------------------------------------------------
  // Listing
  // -------------------------------------------------------------------------------------------

  async list(projectDir: string | null): Promise<{
    projectDir: string | null;
    plugins: PluginInfo[];
    marketplaces: MarketplaceInfo[];
    offers: PluginComponents["offers"];
    storeDir: string;
  }> {
    const found = await this.#resolve(projectDir);
    const marketplaces: MarketplaceInfo[] = [];
    const dawgNames = new Set(found.dawgMarketplaces.map((m) => m.name));
    for (const known of found.dawgMarketplaces) {
      marketplaces.push(await this.#marketplaceInfo(known, "dawg"));
    }
    for (const known of found.claudeMarketplaces) {
      if (!dawgNames.has(known.name))
        marketplaces.push(await this.#marketplaceInfo(known, "claude"));
    }
    // Round 9: settings catalogues are read in place, as dawg's.
    for (const known of (await this.#known(projectDir)).settings) {
      if (
        !dawgNames.has(known.name) &&
        !found.claudeMarketplaces.some((m) => m.name === known.name)
      ) {
        marketplaces.push(await this.#marketplaceInfo(known, "dawg"));
      }
    }
    const plugins: PluginInfo[] = [];
    for (const plugin of found.plugins) {
      const info = pluginInfo(plugin, found.plugins);
      const notes = await this.#commandNotes(plugin.read);
      plugins.push(notes.length === 0 ? info : { ...info, notes: [...info.notes, ...notes] });
    }
    return {
      projectDir,
      plugins,
      marketplaces: marketplaces.sort((a, b) => (a.name < b.name ? -1 : 1)),
      offers: found.offers,
      storeDir: this.store.dir,
    };
  }

  async #info(projectDir: string | null, id: string): Promise<PluginInfo | null> {
    const listed = await this.list(projectDir);
    return listed.plugins.find((plugin) => plugin.id === id) ?? null;
  }

  // -------------------------------------------------------------------------------------------
  // Marketplaces
  // -------------------------------------------------------------------------------------------

  async #known(projectDir: string | null = null): Promise<{
    dawg: KnownMarketplace[];
    claude: KnownMarketplace[];
    settings: KnownMarketplace[];
  }> {
    const place = this.#place(projectDir);
    const [dawg, claude, settings] = await Promise.all([
      readKnownMarketplaces(this.store.marketplacesFile),
      readKnownMarketplaces(path.join(claudePluginsDir(this.#o.homeDir), MARKETPLACES_FILE)),
      readPluginSettings({ projectDir: place, homeDir: this.#o.homeDir, localDir: place }),
    ]);
    // Round 9: catalogues written inline (`source: "settings"`) in the person's own settings, read
    // in place: nothing is fetched, and installing from one still shows the plugin first. One a
    // project's settings write is only offered, and counts once the person adds it (review fix).
    const inline: KnownMarketplace[] = [];
    for (const declared of settings.marketplaces) {
      if (
        declared.scope === "user" &&
        declared.source.ok &&
        declared.source.source.source === "settings"
      ) {
        inline.push({
          name: declared.name,
          source: declared.source.source,
          installLocation: declared.path,
          lastUpdated: null,
        } as KnownMarketplace);
      }
    }
    return { dawg: dawg.marketplaces, claude: claude.marketplaces, settings: inline };
  }

  /** A marketplace by name, dawg's before Claude Code's, then those written in settings. */
  async #findMarketplace(
    name: string,
    projectDir: string | null = null,
  ): Promise<{ known: KnownMarketplace; by: "dawg" | "claude" } | null> {
    const known = await this.#known(projectDir);
    const dawg = known.dawg.find((m) => m.name === name);
    if (dawg !== undefined) return { known: dawg, by: "dawg" };
    const claude = known.claude.find((m) => m.name === name);
    if (claude !== undefined) return { known: claude, by: "claude" };
    const inline = known.settings.find((m) => m.name === name);
    return inline === undefined ? null : { known: inline, by: "dawg" };
  }

  async #catalogue(known: KnownMarketplace): Promise<MarketplaceRead | null> {
    if (known.source?.source === "settings") {
      return readSettingsMarketplace(
        known.name,
        known.source.plugins,
        known.installLocation ?? "settings",
      );
    }
    if (known.installLocation === null) return null;
    if (known.source?.source === "file") {
      return readMarketplace(known.installLocation, known.source.path);
    }
    return readMarketplace(known.installLocation);
  }

  async #marketplaceInfo(known: KnownMarketplace, by: "dawg" | "claude"): Promise<MarketplaceInfo> {
    const read = await this.#catalogue(known);
    const problems = read === null ? ["Its catalogue is not on this Mac."] : [...read.problems];
    if (read !== null && read.name !== null && read.name !== known.name) {
      problems.push(`Its catalogue is named “${read.name}”.`);
    }
    return {
      name: known.name,
      source: known.source === null ? "Claude Code" : describeMarketplaceSource(known.source),
      addedBy: by,
      installLocation: known.installLocation,
      lastUpdated: known.lastUpdated,
      pluginCount: read === null || read.problems.length > 0 ? null : read.entries.length,
      problems,
    };
  }

  /** Fetches a marketplace into a new folder of dawg's, answering its catalogue's root. */
  async #fetchMarketplace(source: MarketplaceSource, into: string): Promise<string> {
    await rm(into, { recursive: true, force: true });
    await mkdir(path.dirname(into), { recursive: true });
    switch (source.source) {
      case "github":
      case "git": {
        const url =
          source.source === "github" ? `https://github.com/${source.repo}.git` : source.url;
        await cloneRepository(url, into, { ref: source.ref ?? null }, this.#o.git);
        const root = source.path === undefined ? into : path.resolve(into, source.path);
        if (!within(root, into)) throw invalid("The marketplace's path leaves its repository.");
        if (root !== into) {
          const problem = await folderProblem(root, into, `The folder ${source.path}`);
          if (problem !== null) throw invalid(problem);
        }
        return root;
      }
      case "url": {
        const doFetch = this.#o.fetch ?? fetch;
        let text: string;
        try {
          const response = await doFetch(source.url, { signal: AbortSignal.timeout(30_000) });
          if (!response.ok) throw new Error(`The server answered ${response.status}.`);
          text = await response.text();
        } catch (error) {
          throw refused(`Could not download ${source.url}: ${messageOf(error)}`);
        }
        const file = path.join(into, ".claude-plugin", "marketplace.json");
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, text, "utf8");
        return into;
      }
      case "directory":
      case "file":
      case "settings":
        throw new Error("A local marketplace is read in place.");
    }
  }

  async marketplaceAdd(projectDir: string | null, input: string): Promise<MarketplaceInfo> {
    let source: MarketplaceSource;
    // Round 9 review: "settings: <name>", the offer of a catalogue a project's settings write
    // inline. dawg keeps the catalogue as it is when the person adds it.
    let inline: string | null = null;
    try {
      const offer = await readInlineOffer(input, projectDir, this.#o.homeDir);
      inline = offer?.path ?? null;
      source =
        offer?.source ??
        (await parseMarketplaceInput(input, projectDir ?? this.#o.homeDir, this.#o.homeDir));
    } catch (error) {
      throw invalid(messageOf(error));
    }
    const known = await this.#known();
    let root: string;
    let read: MarketplaceRead;
    let fetched: string | null = null;
    if (source.source === "directory" || source.source === "file") {
      root = source.source === "directory" ? source.path : path.dirname(path.dirname(source.path));
      read = await readMarketplace(root, source.source === "file" ? source.path : undefined);
    } else if (source.source === "settings" && inline !== null) {
      root = inline;
      read = readSettingsMarketplace(source.name, source.plugins, inline);
    } else {
      fetched = path.join(this.store.dir, "marketplaces", `.adding-${randomUUID()}`);
      try {
        root = await this.#fetchMarketplace(source, fetched);
      } catch (error) {
        await rm(fetched, { recursive: true, force: true });
        if (error instanceof RuntimeError) throw error;
        throw refused(`Could not fetch the marketplace: ${messageOf(error)}`);
      }
      read = await readMarketplace(root);
    }
    const fail = async (message: string): Promise<never> => {
      if (fetched !== null) await rm(fetched, { recursive: true, force: true });
      throw invalid(message);
    };
    if (read.problems.length > 0 || read.name === null) {
      return fail(`Not a marketplace dawg can read: ${read.problems.join(" ")}`);
    }
    const name = read.name;
    if (known.dawg.some((m) => m.name === name)) {
      return fail(`Marketplace “${name}” is already added. Update it instead.`);
    }
    // This Mac's disk does not tell letter case apart: "Acme" and "acme" would share folders.
    const twin = [...known.dawg, ...known.claude].find(
      (m) => m.name !== name && m.name.toLowerCase() === name.toLowerCase(),
    );
    if (twin !== undefined) {
      return fail(
        `Marketplace “${name}” differs from “${twin.name}” only in letter case, which this Mac's disk does not tell apart. Remove “${twin.name}” first, or ask its owner to rename one.`,
      );
    }
    let installLocation = root;
    if (fetched !== null) {
      const final = path.join(this.store.dir, "marketplaces", name);
      await rm(final, { recursive: true, force: true });
      await rename(fetched, final);
      installLocation = path.join(final, path.relative(fetched, root));
    }
    const record = { source, installLocation, lastUpdated: this.#now() };
    await this.store.setMarketplace(name, record);
    return this.#marketplaceInfo({ name, ...record }, "dawg");
  }

  async marketplaceUpdate(name: string | null): Promise<MarketplaceInfo[]> {
    const known = await this.#known();
    if (name !== null && !known.dawg.some((m) => m.name === name)) {
      if (known.claude.some((m) => m.name === name)) {
        throw refused(
          `${name} is Claude Code's marketplace: dawg reads its copy and never changes it. Add it to dawg to update it here.`,
        );
      }
      throw invalid(`No marketplace is named ${name}.`);
    }
    const targets = known.dawg.filter((m) => name === null || m.name === name);
    const updated: MarketplaceInfo[] = [];
    for (const target of targets) {
      const source = target.source;
      if (
        source !== null &&
        source.source !== "directory" &&
        source.source !== "file" &&
        // An added inline catalogue keeps the copy the person added.
        source.source !== "settings"
      ) {
        const final = path.join(this.store.dir, "marketplaces", target.name);
        const fresh = path.join(this.store.dir, "marketplaces", `.updating-${randomUUID()}`);
        let root: string;
        try {
          root = await this.#fetchMarketplace(source, fresh);
        } catch (error) {
          await rm(fresh, { recursive: true, force: true });
          throw refused(`Could not update ${target.name}: ${messageOf(error)}`);
        }
        await rm(final, { recursive: true, force: true });
        await rename(fresh, final);
        target.installLocation = path.join(final, path.relative(fresh, root));
      }
      const record = {
        source: target.source,
        installLocation: target.installLocation,
        lastUpdated: this.#now(),
      };
      await this.store.setMarketplace(target.name, record);
      updated.push(await this.#marketplaceInfo({ name: target.name, ...record }, "dawg"));
    }
    return updated;
  }

  async marketplaceRemove(name: string): Promise<string[]> {
    const known = await this.#known();
    const target = known.dawg.find((m) => m.name === name);
    if (target === undefined) {
      if (known.claude.some((m) => m.name === name)) {
        throw refused(`${name} is Claude Code's marketplace: remove it with Claude Code.`);
      }
      throw invalid(`No marketplace is named ${name}.`);
    }
    // Its plugins dawg installed go with it, as documented.
    const removed: string[] = [];
    const installed = await this.#dawgInstalls();
    for (const [id, records] of installed) {
      if (!id.endsWith(`@${name}`)) continue;
      for (const record of records) await this.#removeRecord(id, record, false);
      removed.push(id);
    }
    await this.store.setMarketplace(name, null);
    const clone = path.join(this.store.dir, "marketplaces", name);
    await rm(clone, { recursive: true, force: true });
    return removed;
  }

  async marketplaceBrowse(
    projectDir: string | null,
    name: string,
  ): Promise<{ marketplace: MarketplaceInfo; entries: MarketplaceEntry[] }> {
    const found = await this.#findMarketplace(name);
    if (found === null) throw invalid(`No marketplace is named ${name}.`);
    const marketplace = await this.#marketplaceInfo(found.known, found.by);
    const read = await this.#catalogue(found.known);
    if (read === null) return { marketplace, entries: [] };
    const listed = await this.list(projectDir);
    const installed = new Set(listed.plugins.map((plugin) => plugin.id));
    const fromUrl = found.known.source?.source === "url";
    const entries: MarketplaceEntry[] = [];
    for (const entry of read.entries) {
      let fetchable = entry.source.kind !== "unfetchable";
      let reason = entry.source.kind === "unfetchable" ? entry.source.reason : null;
      if (
        entry.source.kind === "relative" &&
        (fromUrl || !(await isDirectory(entry.source.path)))
      ) {
        fetchable = false;
        reason = fromUrl
          ? "This marketplace was added from a link to its catalogue, so its plugins' folders are not here."
          : `Its folder is missing: ${entry.source.written}`;
      } else if (entry.source.kind === "relative") {
        const problem = await folderProblem(entry.source.path, read.root, "Its folder");
        if (problem !== null) {
          fetchable = false;
          reason = problem;
        }
      }
      const id = `${entry.name}@${name}`;
      entries.push({
        name: entry.name,
        id,
        description: entry.description,
        version: entry.version,
        category: entry.category,
        source: describePluginSource(entry.source),
        fetchable,
        reason,
        installed: installed.has(id),
      });
    }
    return { marketplace, entries };
  }

  // -------------------------------------------------------------------------------------------
  // Preview and install
  // -------------------------------------------------------------------------------------------

  async #clearOldPreviews(): Promise<void> {
    const now = Date.now();
    for (const [id, staged] of this.#previews) {
      if (now - staged.createdAt > PREVIEW_TTL_MS) {
        this.#previews.delete(id);
        await rm(staged.dir, { recursive: true, force: true });
      }
    }
  }

  /** Fetches what `input` names into a staging folder and reads it there. */
  async #stage(
    projectDir: string | null,
    input: InstallSource,
  ): Promise<Omit<Staged, "previewId">> {
    const dir = path.join(this.store.dir, "staging", randomUUID());
    const plugin = path.join(dir, "plugin");
    const fetchDir = path.join(dir, "fetch");
    await mkdir(dir, { recursive: true });
    try {
      let marketplace = DIRECT_MARKETPLACE;
      let entry: Record<string, unknown> | null = null;
      let entryName: string | null = null;
      // Set inside fromGit below; an object so the type checker does not narrow it to null.
      const fetched: { commit: string | null; npmVersion: string | null } = {
        commit: null,
        npmVersion: null,
      };
      let sourceText: string;
      const fromGit = async (
        url: string,
        ref: string | null,
        sha: string | null,
        sub: string | null,
      ) => {
        try {
          fetched.commit = await cloneRepository(url, fetchDir, { ref, sha }, this.#o.git);
        } catch (error) {
          throw refused(`Could not fetch ${url}: ${messageOf(error)}`);
        }
        const root = sub === null ? fetchDir : path.resolve(fetchDir, sub);
        if (!within(root, fetchDir) || !(await isDirectory(root))) {
          throw invalid(`The repository has no folder ${sub}.`);
        }
        const problem = await folderProblem(root, fetchDir, `The folder ${sub ?? "."}`);
        if (problem !== null) throw invalid(problem);
        await copyPlugin(root, plugin);
      };
      switch (input.kind) {
        case "directory": {
          if (!(await isDirectory(input.path))) throw invalid(`No folder at ${input.path}.`);
          // The folder the person named, links followed: its files are copied, not a link to it.
          await copyPlugin(await realpath(input.path), plugin);
          sourceText = input.path;
          break;
        }
        case "github":
          await fromGit(`https://github.com/${input.repo}.git`, input.ref ?? null, null, null);
          sourceText = `github: ${input.repo}${input.ref === undefined ? "" : `#${input.ref}`}`;
          break;
        case "git":
          await fromGit(input.url, input.ref ?? null, null, null);
          sourceText = `${input.url}${input.ref === undefined ? "" : `#${input.ref}`}`;
          break;
        case "marketplace": {
          const found = await this.#findMarketplace(input.marketplace, projectDir);
          if (found === null) throw invalid(`No marketplace is named ${input.marketplace}.`);
          const read = await this.#catalogue(found.known);
          const name = typeof input.entry.name === "string" ? input.entry.name : "";
          if (pluginNameProblem(name) !== null) {
            throw invalid(`“${shownName(name)}” is not a plugin name dawg can install.`);
          }
          const listed = read?.entries.find((e) => e.name === name);
          if (read === null || listed === undefined) {
            throw invalid(`${input.marketplace} lists no plugin named ${name}.`);
          }
          marketplace = input.marketplace;
          entry = listed.raw;
          entryName = listed.name;
          sourceText = `marketplace ${input.marketplace} (${describePluginSource(listed.source)})`;
          const source = listed.source;
          switch (source.kind) {
            case "relative": {
              if (found.known.source?.source === "url" || !(await isDirectory(source.path))) {
                throw invalid(
                  `${name}'s folder is not here: ${input.marketplace} was added from a link to its catalogue, or the folder is missing.`,
                );
              }
              const problem = await folderProblem(source.path, read.root, `${name}'s folder`);
              if (problem !== null) throw invalid(problem);
              await copyPlugin(source.path, plugin);
              break;
            }
            case "github":
              await fromGit(`https://github.com/${source.repo}.git`, source.ref, source.sha, null);
              break;
            case "git":
              await fromGit(source.url, source.ref, source.sha, null);
              break;
            case "git-subdir":
              await fromGit(source.url, source.ref, source.sha, source.subdir);
              break;
            case "npm":
              // Round 9: with the person's own npm; nothing in the package runs.
              try {
                fetched.npmVersion = await fetchNpmPackage(
                  source.spec,
                  source.registry,
                  plugin,
                  this.#o.npm,
                );
              } catch (error) {
                throw refused(`Could not fetch ${source.spec}: ${messageOf(error)}`);
              }
              break;
            case "unfetchable":
              throw invalid(`dawg cannot fetch ${name}: ${source.reason}`);
          }
          break;
        }
      }
      await rm(fetchDir, { recursive: true, force: true });
      if ((await lstat(plugin)).isSymbolicLink()) throw invalid("The plugin's folder is a link.");
      const id0 = `${entryName ?? sourceName(input)}@${marketplace}`;
      let read = await readPlugin({
        root: plugin,
        id: id0,
        origin: "dawg",
        scope: "user",
        storeRoot: this.#o.storeRoot,
        projectDir,
        entry,
      });
      // A marketplace's plugin is named by its entry; any other by its manifest, else its source.
      const id = `${entryName ?? read.name}@${marketplace}`;
      if (id !== id0) {
        read = await readPlugin({
          root: plugin,
          id,
          origin: "dawg",
          scope: "user",
          storeRoot: this.#o.storeRoot,
          projectDir,
          entry,
        });
      }
      const sha = fetched.commit;
      const version =
        read.version ??
        (typeof entry?.version === "string" ? entry.version : null) ??
        fetched.npmVersion ??
        (sha === null ? "unknown" : sha.slice(0, 12));
      return {
        dir,
        root: plugin,
        id,
        marketplace,
        source:
          input.kind === "marketplace"
            ? { kind: "marketplace", marketplace, entry: entry ?? {} }
            : input,
        sourceText,
        version,
        contentHash: await treeHash(plugin),
        read,
      };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** What `input` means as an install source: a folder, a git URL, owner/repo, an entry. */
  async #installSource(projectDir: string | null, input: string): Promise<InstallSource> {
    let parsed: ReturnType<typeof parseInstallInput>;
    try {
      parsed = parseInstallInput(input, projectDir ?? this.#o.homeDir, this.#o.homeDir);
    } catch (error) {
      throw invalid(messageOf(error));
    }
    if (parsed.kind !== "marketplace") return parsed;
    if (parsed.marketplace !== null) {
      return { kind: "marketplace", marketplace: parsed.marketplace, entry: { name: parsed.name } };
    }
    // A bare name: the one marketplace that lists it.
    const known = await this.#known(projectDir);
    const names = new Set([...known.dawg, ...known.claude, ...known.settings].map((m) => m.name));
    const having: string[] = [];
    for (const name of names) {
      const found = await this.#findMarketplace(name, projectDir);
      const read = found === null ? null : await this.#catalogue(found.known);
      if (read?.entries.some((entry) => entry.name === parsed.name)) having.push(name);
    }
    if (having.length === 0) {
      throw invalid(
        `No marketplace lists a plugin named ${parsed.name}. Add its marketplace first, or give a folder or git URL.`,
      );
    }
    if (having.length > 1) {
      throw invalid(
        `${having.length} marketplaces list ${parsed.name}: name one, as ${parsed.name}@${having[0]}.`,
      );
    }
    return { kind: "marketplace", marketplace: having[0] as string, entry: { name: parsed.name } };
  }

  /**
   * Fetches and reads a plugin without installing it. `input` is what the person typed (a folder,
   * a git URL, owner/repo, name@marketplace), or a marketplace's entry named exactly, as the app
   * sends one picked from a list: that is never read as typed text, so a name cannot become a
   * folder or a repository.
   */
  async preview(
    projectDir: string | null,
    input: string | { marketplace: string; name: string },
  ): Promise<PluginPreview> {
    await this.#clearOldPreviews();
    let source: InstallSource;
    if (typeof input === "string") source = await this.#installSource(projectDir, input);
    else {
      if (!isSafeName(input.marketplace)) {
        throw invalid(`“${shownName(input.marketplace)}” is not a marketplace name.`);
      }
      const problem = pluginNameProblem(input.name);
      if (problem !== null) throw invalid(`${problem}.`);
      source = { kind: "marketplace", marketplace: input.marketplace, entry: { name: input.name } };
    }
    const staged = await this.#stage(projectDir, source);
    const previewId = randomUUID();
    this.#previews.set(previewId, { ...staged, previewId, createdAt: Date.now() });
    const records = (await this.#dawgInstalls()).get(staged.id) ?? [];
    const projectDirs = projectDir === null ? [] : [path.resolve(projectDir)];
    const installedIn = records
      .filter(
        (r) =>
          r.scope === "user" || (r.projectPath !== null && projectDirs.includes(r.projectPath)),
      )
      .map((r) => r.scope);
    const read = staged.read;
    const notes = [...read.problems, ...read.notes, ...(await this.#commandNotes(read))];
    const partial = read.components.some((part) => part.status !== "loaded");
    // Round 9: the values it will ask for, the commands it adds, the plugins it needs.
    const config = configSummary(read);
    const dependencies =
      read.dependencies.length === 0
        ? null
        : await this.#dependencyOffers(projectDir, staged.id, read);
    return {
      previewId,
      id: staged.id,
      name: read.name,
      marketplace: staged.marketplace,
      version: staged.version,
      description: read.description,
      source: staged.sourceText,
      status:
        read.problems.length > 0
          ? "invalid"
          : partial || read.notes.length > 0
            ? "partly-supported"
            : "loaded",
      notes,
      components: read.components,
      codeHash: read.codeHash,
      installedIn,
      defaultEnabled: read.defaultEnabled,
      ...(config === undefined ? {} : { config }),
      ...(read.commands.length === 0 ? {} : { commands: read.commands }),
      ...(dependencies === null ? {} : { dependencies }),
    };
  }

  // -------------------------------------------------------------------------------------------
  // Round 9: dependencies
  // -------------------------------------------------------------------------------------------

  /**
   * `read`'s dependencies as they stand here, each marked `installable` when a marketplace dawg
   * knows lists it and may be depended on: the declaring plugin's own, or one its marketplace
   * names in `allowCrossMarketplaceDependenciesOn`, as documented. Installing one is always the
   * person's own choice, through its own preview.
   */
  async #dependencyOffers(
    projectDir: string | null,
    id: string,
    read: PluginRead,
  ): Promise<PluginDependencyInfo[]> {
    const found = await this.#resolve(projectDir);
    const own = splitPluginId(id)?.marketplace ?? DIRECT_MARKETPLACE;
    const ownCatalogue = await this.#findMarketplace(own, projectDir).then((m) =>
      m === null ? null : this.#catalogue(m.known),
    );
    const allowed = new Set([own, ...(ownCatalogue?.allowCrossMarketplaceDependenciesOn ?? [])]);
    const out: PluginDependencyInfo[] = [];
    for (const info of dependencyInfo(read, id, found.plugins)) {
      let installable = false;
      const split = splitPluginId(info.id);
      if (!info.installed && split !== null && allowed.has(split.marketplace)) {
        const market = await this.#findMarketplace(split.marketplace, projectDir);
        const catalogue = market === null ? null : await this.#catalogue(market.known);
        installable = catalogue?.entries.some((entry) => entry.name === split.name) === true;
      }
      out.push({ ...info, installable });
    }
    return out;
  }

  /** The plugins that are on here and need `id`. */
  #dependents(plugins: readonly ResolvedPlugin[], id: string): string[] {
    return plugins
      .filter((p) => p.enabled && p.id !== id)
      .filter((p) => {
        const own = splitPluginId(p.id)?.marketplace ?? DIRECT_MARKETPLACE;
        return p.read.dependencies.some((dep) => dependencyId(dep, own) === id);
      })
      .map((p) => p.id);
  }

  // -------------------------------------------------------------------------------------------
  // Round 9: values
  // -------------------------------------------------------------------------------------------

  /** The values `id` asks for, with which are set (never a sensitive one's value). */
  async config(projectDir: string | null, id: string): Promise<PluginConfig> {
    const found = await this.#resolve(projectDir);
    const plugin = found.plugins.find((p) => p.id === id);
    if (plugin === undefined) throw invalid(`No installed plugin has the id “${shownName(id)}”.`);
    const { read } = plugin;
    const group = (
      server: string | null,
      title: string,
      options: PluginRead["userConfig"],
      values: PluginRead["config"],
    ): PluginConfig["groups"][number] => ({
      server,
      title,
      options: options.map((option) => ({
        key: option.key,
        type: option.type,
        title: option.title,
        description: option.description,
        required: option.required,
        sensitive: option.sensitive,
        multiple: option.multiple,
        choices: option.options,
        min: option.min,
        max: option.max,
        default: option.sensitive ? null : option.default,
        set: values.set.includes(option.key),
        value:
          option.sensitive || !values.set.includes(option.key)
            ? null
            : (ownValue(values.values, option.key) ?? null),
      })),
      missing: values.missing,
    });
    const groups: PluginConfig["groups"] = [];
    if (read.userConfig.length > 0) {
      groups.push(group(null, read.name, read.userConfig, read.config));
    }
    for (const bundle of read.bundles) {
      if (bundle.options.length === 0) continue;
      groups.push(group(bundle.name, `MCP server ${bundle.name}`, bundle.options, bundle.values));
    }
    return { id, name: read.name, groups };
  }

  /**
   * Sets values of `id` (its own, or a bundle's with `server`), checked against what it asks
   * for. Sessions opened afterwards, and `/reload-plugins`, use them.
   */
  async configure(
    projectDir: string | null,
    id: string,
    change: ValuesChange,
  ): Promise<PluginConfig> {
    return this.configureAll(projectDir, id, [change]);
  }

  /**
   * Several groups at once (`dawg plugin configure --values-stdin`, `install --config`): every
   * value is checked before any is saved, so a refused one leaves all of them as they were.
   */
  async configureAll(
    projectDir: string | null,
    id: string,
    changes: readonly ValuesChange[],
  ): Promise<PluginConfig> {
    const found = await this.#resolve(projectDir);
    const plugin = found.plugins.find((p) => p.id === id);
    if (plugin === undefined) throw invalid(`No installed plugin has the id “${shownName(id)}”.`);
    const planned: [readonly UserConfigOption[], ValuesChange][] = [];
    for (const change of changes) {
      const options =
        change.server === undefined
          ? plugin.read.userConfig
          : plugin.read.bundles.find((b) => b.name === change.server)?.options;
      if (options === undefined) throw invalid(`${id} has no MCP bundle named ${change.server}.`);
      if (options.length === 0) throw invalid(`${id} asks for no values.`);
      const where = change.server === undefined ? "" : `${change.server}.`;
      for (const [key, value] of Object.entries(change.values)) {
        const option = options.find((o) => o.key === key);
        if (option === undefined) throw invalid(`${id} asks for no value named ${where}${key}.`);
        const checked = checkUserConfigValue(option, value);
        if (!checked.ok) throw invalid(`${where}${key}: ${checked.problem}`);
      }
      planned.push([options, change]);
    }
    try {
      for (const [options, change] of planned) await this.values.set(id, options, change);
    } catch (error) {
      if (error instanceof PluginValueError) throw invalid(error.message);
      throw refused(`Could not save the values: ${messageOf(error)}`);
    }
    // A plugin that now waits for a value runs nothing; one that waited may run again.
    await this.#changed();
    return this.config(projectDir, id);
  }

  /**
   * Where dawg keeps its copy of `id` at `version`: `cache/<marketplace>/<name>/<version>`, built
   * only from names that cannot be paths, and checked to be inside the cache.
   */
  #cacheDir(id: string, version: string): string {
    const split = splitPluginId(id);
    if (split === null || !isSafeName(split.name) || !isSafeName(split.marketplace)) {
      throw invalid(`“${shownName(id)}” is not a plugin id dawg can install.`);
    }
    const cache = path.join(this.store.dir, "cache");
    const dest = path.join(cache, split.marketplace, split.name, versionDir(version));
    if (!within(dest, cache) || dest === cache) throw invalid(`${id} cannot be kept in the cache.`);
    return dest;
  }

  /**
   * Why installing `id` into `dest` would touch another plugin, or null: an installed id that
   * differs only in letter case (this Mac's disk does not tell them apart), or that shares its
   * data folder's name, or another install whose copy is `dest`, holds it, or sits inside it.
   * Claude Code's installs count for the data folder, which dawg keeps for them too.
   */
  async #clash(id: string, dest: string): Promise<string | null> {
    const dawg = await this.#dawgInstalls();
    const claude = await readInstalledPlugins(
      path.join(claudePluginsDir(this.#o.homeDir), INSTALLED_FILE),
    );
    const dataName = pluginDataName(id).toLowerCase();
    for (const other of new Set([...dawg.keys(), ...claude.plugins.keys()])) {
      if (other === id) continue;
      if (other.toLowerCase() === id.toLowerCase()) {
        return `${id} differs from the installed ${other} only in letter case, which this Mac's disk does not tell apart. Remove ${other} first.`;
      }
      if (pluginDataName(other).toLowerCase() === dataName) {
        return `${id} and the installed ${other} would share a data folder. Remove ${other} first.`;
      }
    }
    const mine = dest.toLowerCase();
    for (const [other, records] of dawg) {
      if (other === id) continue;
      for (const record of records) {
        const theirs = path.resolve(record.installPath).toLowerCase();
        if (within(theirs, mine) || within(mine, theirs)) {
          return `${id}'s copy would replace ${other}'s. Remove ${other} first.`;
        }
      }
    }
    return null;
  }

  async install(
    projectDir: string | null,
    previewId: string,
    scope: PluginScope = "user",
  ): Promise<{ plugin: PluginInfo; settingsPath: string | null }> {
    const staged = this.#previews.get(previewId);
    if (staged === undefined) {
      throw refused("That preview is no longer kept. Preview the plugin again, then install it.");
    }
    if (staged.read.problems.length > 0) {
      throw refused(`${staged.id} cannot be installed: ${staged.read.problems.join(" ")}`);
    }
    if (scope !== "user" && projectDir === null) {
      throw invalid("Choose a project to install a plugin for it.");
    }
    const dest = this.#cacheDir(staged.id, staged.version);
    const clash = await this.#clash(staged.id, dest);
    if (clash !== null) throw refused(clash);
    this.#previews.delete(previewId);
    await rm(dest, { recursive: true, force: true });
    await mkdir(path.dirname(dest), { recursive: true });
    await rename(staged.root, dest);
    await rm(staged.dir, { recursive: true, force: true });
    const now = this.#now();
    const projectPath = scope === "user" || projectDir === null ? null : path.resolve(projectDir);
    let previous: InstallRecord | undefined;
    await this.store.editInstalls(staged.id, (records) => {
      previous = records.find((r) => r.scope === scope && r.projectPath === projectPath);
      const rest = records.filter((r) => r !== previous);
      return [
        ...rest,
        {
          scope,
          projectPath,
          version: staged.version,
          installPath: dest,
          installedAt: previous?.installedAt ?? now,
          lastUpdated: now,
          source: staged.source,
          contentHash: staged.contentHash,
        },
      ];
    });
    if (previous !== undefined && previous.installPath !== dest) {
      await this.#dropUnusedCopy(previous.installPath);
    }
    // Installing after the preview approves the code it showed.
    if (staged.read.codeHash !== null)
      await this.store.setApproval(staged.id, staged.read.codeHash);
    let settingsPath: string | null = null;
    if (staged.read.defaultEnabled) {
      settingsPath = await this.#writeEnabled(scope, projectDir, staged.id, true);
    }
    const plugin = await this.#info(projectDir, staged.id);
    if (plugin === null) throw refused(`${staged.id} was installed, but could not be read back.`);
    return { plugin, settingsPath };
  }

  // -------------------------------------------------------------------------------------------
  // Update, remove, on and off, approve
  // -------------------------------------------------------------------------------------------

  async #dawgInstalls(): Promise<Map<string, InstallRecord[]>> {
    return (await readInstalledPlugins(this.store.installedFile)).plugins;
  }

  /** dawg's install of `id` that applies here (in `scope` when given). */
  async #record(
    projectDir: string | null,
    id: string,
    scope: PluginScope | undefined,
    verb: string,
  ): Promise<InstallRecord> {
    const records = (await this.#dawgInstalls()).get(id) ?? [];
    const dir = projectDir === null ? null : path.resolve(projectDir);
    const applying = records
      .filter((r) => r.scope === "user" || (dir !== null && r.projectPath === dir))
      .filter((r) => scope === undefined || r.scope === scope)
      .sort((a, b) => SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope]);
    const found = applying[0];
    if (found !== undefined) return found;
    const listed = await this.#info(projectDir, id);
    if (listed?.installedBy === "claude") {
      throw refused(
        `${id} was installed with Claude Code: dawg reads it in place and never changes it. ${verb} it with Claude Code, or turn it off for dawg here.`,
      );
    }
    throw invalid(
      scope === undefined
        ? `${id} is not installed here.`
        : `${id} is not installed in the ${scope} scope here.`,
    );
  }

  /** Removes a cached copy no install uses any more. */
  async #dropUnusedCopy(installPath: string): Promise<void> {
    const cache = path.join(this.store.dir, "cache");
    if (!path.resolve(installPath).startsWith(`${cache}${path.sep}`)) return;
    for (const records of (await this.#dawgInstalls()).values()) {
      if (records.some((r) => path.resolve(r.installPath) === path.resolve(installPath))) return;
    }
    await rm(installPath, { recursive: true, force: true });
    // And the plugin's and the marketplace's folders in the cache, once they hold nothing.
    let parent = path.dirname(path.resolve(installPath));
    while (parent.startsWith(`${cache}${path.sep}`)) {
      const left = await readdir(parent).catch(() => [] as string[]);
      if (left.length > 0) break;
      await rm(parent, { recursive: true, force: true });
      parent = path.dirname(parent);
    }
  }

  async update(
    projectDir: string | null,
    id: string,
    scope?: PluginScope,
  ): Promise<{ plugin: PluginInfo; from: string | null; to: string | null; changed: boolean }> {
    const record = await this.#record(projectDir, id, scope, "Update");
    const source = record.source;
    if (source === null) throw refused(`dawg does not know where ${id} came from.`);
    let input: InstallSource = source;
    if (source.kind === "marketplace") {
      // A marketplace of dawg's is fetched again first, so its latest entry is used.
      const found = await this.#findMarketplace(source.marketplace);
      if (found === null)
        throw refused(`The marketplace ${source.marketplace} is no longer known.`);
      if (found.by === "dawg") await this.marketplaceUpdate(source.marketplace);
      input = { ...source, entry: { name: id.slice(0, id.lastIndexOf("@")) } };
    }
    const staged = await this.#stage(projectDir, input);
    if (staged.read.problems.length > 0) {
      await rm(staged.dir, { recursive: true, force: true });
      throw refused(`The new version cannot be used: ${staged.read.problems.join(" ")}`);
    }
    // An update is the same plugin, newer: one that names itself as another would take that
    // plugin's place (its copy, its approval).
    if (staged.id !== id) {
      await rm(staged.dir, { recursive: true, force: true });
      throw refused(
        `The new version of ${id} names itself ${staged.id}, so it is not used. Remove ${id} and install ${staged.id} if you want it.`,
      );
    }
    const from = record.version;
    if (staged.contentHash === record.contentHash && staged.version === record.version) {
      await rm(staged.dir, { recursive: true, force: true });
      const plugin = await this.#info(projectDir, id);
      if (plugin === null) throw refused(`${id} could not be read.`);
      return { plugin, from, to: from, changed: false };
    }
    let dest: string;
    try {
      dest = this.#cacheDir(id, staged.version);
      const clash = await this.#clash(id, dest);
      if (clash !== null) throw refused(clash);
    } catch (error) {
      await rm(staged.dir, { recursive: true, force: true });
      throw error;
    }
    if (path.resolve(dest) !== path.resolve(record.installPath)) {
      await rm(dest, { recursive: true, force: true });
    } else {
      await rm(record.installPath, { recursive: true, force: true });
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await rename(staged.root, dest);
    await rm(staged.dir, { recursive: true, force: true });
    const now = this.#now();
    await this.store.editInstalls(id, (records) =>
      records.map((r) =>
        r.scope === record.scope && r.projectPath === record.projectPath
          ? {
              ...r,
              version: staged.version,
              installPath: dest,
              lastUpdated: now,
              source: staged.source,
              contentHash: staged.contentHash,
            }
          : r,
      ),
    );
    if (path.resolve(dest) !== path.resolve(record.installPath)) {
      await this.#dropUnusedCopy(record.installPath);
    }
    // Its enabled state stays as it was; changed code waits for approval (resolve.ts).
    const plugin = await this.#info(projectDir, id);
    if (plugin === null) throw refused(`${id} was updated, but could not be read back.`);
    await this.#changed();
    return { plugin, from, to: staged.version, changed: true };
  }

  async #removeRecord(id: string, record: InstallRecord, keepData: boolean): Promise<void> {
    await this.store.editInstalls(id, (records) =>
      records.filter((r) => !(r.scope === record.scope && r.projectPath === record.projectPath)),
    );
    await this.#dropUnusedCopy(record.installPath);
    // Its own line in the settings of that scope goes too; other files are left as they are.
    try {
      const file = dawgSettingsPath(record.scope, {
        projectDir: record.projectPath,
        homeDir: this.#o.homeDir,
      });
      await editDawgSettingsFile(
        file,
        (data) => {
          if (isObject(data.enabledPlugins) && id in data.enabledPlugins) {
            delete data.enabledPlugins[id];
            if (Object.keys(data.enabledPlugins).length === 0) delete data.enabledPlugins;
          }
        },
        { homeDir: this.#o.homeDir },
      );
    } catch {
      // A settings file that cannot be written keeps its line; the plugin is gone either way.
    }
    const left = (await this.#dawgInstalls()).get(id) ?? [];
    if (left.length === 0) {
      await this.store.setApproval(id, null);
      // Round 9 review: the folders of its commands hold dawg's scripts and links, never its data.
      await rm(path.join(this.store.dir, PLUGIN_BINS_DIR, pluginDataName(id)), {
        recursive: true,
        force: true,
      });
      if (!keepData) {
        await rm(pluginDataDir(this.#o.storeRoot, id), { recursive: true, force: true });
        // Round 9: its values and its unpacked bundles go with its data.
        await this.values.remove(id).catch(() => {});
        await rm(path.join(this.store.dir, "mcpb", pluginDataName(id)), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  async remove(
    projectDir: string | null,
    id: string,
    scope?: PluginScope,
    keepData = false,
  ): Promise<{ scope: PluginScope }> {
    const record = await this.#record(projectDir, id, scope, "Remove");
    await this.#removeRecord(id, record, keepData);
    await this.#changed();
    return { scope: record.scope };
  }

  async #writeEnabled(
    scope: DawgSettingsScope,
    projectDir: string | null,
    id: string,
    enabled: boolean,
  ): Promise<string> {
    try {
      const file = dawgSettingsPath(scope, { projectDir, homeDir: this.#o.homeDir });
      const result = await editDawgSettingsFile(
        file,
        (data) => {
          const map = isObject(data.enabledPlugins) ? data.enabledPlugins : {};
          map[id] = enabled;
          data.enabledPlugins = map;
        },
        { homeDir: this.#o.homeDir },
      );
      return result.path;
    } catch (error) {
      if (error instanceof SettingsWriteError) throw refused(error.message);
      throw error;
    }
  }

  async setEnabled(
    projectDir: string | null,
    id: string,
    enabled: boolean,
    scope?: PluginScope,
  ): Promise<{ path: string; plugin: PluginInfo | null }> {
    const found = await resolvePlugins({
      homeDir: this.#o.homeDir,
      storeRoot: this.#o.storeRoot,
      projectDir,
    });
    const plugin = found.plugins.find((p) => p.id === id);
    if (plugin === undefined) throw invalid(`${id} is not installed here.`);
    // Where it is decided in dawg's files, else where it is installed: the write then decides.
    const decided = found.settings.decided.get(id);
    const where: PluginScope =
      scope ?? (decided?.origin === "dawg" ? decided.scope : plugin.record.scope);
    if (where !== "user" && projectDir === null) {
      throw invalid("Choose a project to change its settings.");
    }
    // Round 9, as documented: a plugin another one that is on needs stays on, and turning one
    // on turns on what it needs (each installed already; a missing one is named).
    if (!enabled) {
      const needing = this.#dependents(found.plugins, id);
      if (needing.length > 0) {
        throw refused(
          `${needing.join(", ")} ${needing.length === 1 ? "needs" : "need"} ${id}: turn ${needing.length === 1 ? "it" : "them"} off first.`,
        );
      }
    } else {
      const own = splitPluginId(id)?.marketplace ?? DIRECT_MARKETPLACE;
      const missing: string[] = [];
      const toEnable: string[] = [];
      const visit = (p: ResolvedPlugin, seen: Set<string>) => {
        const market = splitPluginId(p.id)?.marketplace ?? own;
        for (const dep of p.read.dependencies) {
          const depId = dependencyId(dep, market);
          if (seen.has(depId)) continue;
          seen.add(depId);
          const other = found.plugins.find((q) => q.id === depId);
          if (other === undefined) missing.push(depId);
          else {
            if (!other.enabled) toEnable.push(depId);
            visit(other, seen);
          }
        }
      };
      visit(plugin, new Set([id]));
      if (missing.length > 0) {
        throw refused(
          `${id} needs ${missing.join(", ")}, which ${missing.length === 1 ? "is" : "are"} not installed. Install ${missing.length === 1 ? "it" : "them"} first: /plugin install ${missing[0]}`,
        );
      }
      for (const depId of toEnable) await this.#writeEnabled(where, projectDir, depId, true);
    }
    const written = await this.#writeEnabled(where, projectDir, id, enabled);
    await this.#changed();
    return { path: written, plugin: await this.#info(projectDir, id) };
  }

  async approve(projectDir: string | null, id: string, hash: string): Promise<PluginInfo> {
    const before = await this.#info(projectDir, id);
    if (before === null) throw invalid(`${id} is not installed here.`);
    if (before.codeHash === null) return before;
    if (before.codeHash !== hash) {
      throw refused(`${id}'s code changed since you saw it. Look at it again, then approve it.`);
    }
    await this.store.setApproval(id, hash);
    await this.#changed();
    return (await this.#info(projectDir, id)) ?? before;
  }

  /** Review (round 9): tells the engine a plugin changed (`changed`). */
  async #changed(): Promise<void> {
    await this.#o.changed?.().catch(() => {});
  }

  /** The copy a preview made, for tests. */
  stagedRoot(previewId: string): string | null {
    return this.#previews.get(previewId)?.root ?? null;
  }
}
