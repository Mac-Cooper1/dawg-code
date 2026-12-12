// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${CLAUDE_PLUGIN_ROOT} and the other variables literally
/**
 * One plugin folder into the parts dawg runs (code.claude.com/docs/en/plugins-reference): skills,
 * commands, agents, hooks and MCP servers, each namespaced with the plugin's name, with the
 * plugin variables written in. Parts dawg does not run (themes, monitors, `bin/`) are listed
 * with why, never dropped silently. Round 6: LSP servers run too (the engine's lsp/).
 *
 * Default places, and how the manifest's fields change them:
 *   skills/<name>/SKILL.md   `skills` adds folders ("." is the plugin's root)
 *   commands/**.md           `commands` replaces the folder (paths, or a map of named commands)
 *   agents/**.md             `agents` replaces the folder (files)
 *   hooks/hooks.json         `hooks` adds (files with a "hooks" key, or the events inline)
 *   .mcp.json                `mcpServers` adds; a later server of the same name replaces one before
 *   .lsp.json                `lspServers` adds; a later server of the same name replaces one before
 *   output-styles/           `outputStyles` replaces the folder
 *   workflows/*.js           `workflows` replaces the folder (files or folders; round 7 follow-up)
 */
import { createHash } from "node:crypto";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompatItemStatus, CompatSource, PluginComponent } from "@dawg/protocol";
import { defineAgent, emptyAgent, toolGrants } from "../agents/read.ts";
import type { AgentDefinition } from "../agents/types.ts";
import { type HookDefinition, type HookFile, parseHooksValue } from "../hooks/read.ts";
import { hookSupport } from "../hooks/support.ts";
import { compareCodeUnits } from "../internal/paths.ts";
import { type LspServerConfig, parseLspServerConfig } from "../lsp/config.ts";
import { commandLine } from "../mcp/config.ts";
import { isPlainObject, listFiles, readFrontMatter, readJson, readText } from "../report/files.ts";
import { defineSkill } from "../skills/read.ts";
import { parseInjections } from "../skills/substitute.ts";
import type { SkillDefinition } from "../skills/types.ts";
import type { PluginBinFile } from "./bin.ts";
import { readBundle } from "./bundles.ts";
import { type PluginDependency, readDependencies } from "./dependencies.ts";
import { pluginFiles } from "./files.ts";
import {
  componentPath,
  defaultEnabled,
  insideFolder,
  isSafeName,
  type ManifestRead,
  manifestText,
  pathList,
  pluginNameProblem,
  readManifest,
  shownName,
} from "./manifest.ts";
import { splitPluginId } from "./sources.ts";
import {
  hideSecrets,
  ownValue,
  type PluginValuesInput,
  readUserConfigSchema,
  sensitiveTexts,
  substituteUserConfig,
  substituteUserConfigDeep,
  type UserConfigOption,
  type UserConfigValues,
  userConfigEnv,
  userConfigReferences,
  valuesInForce,
} from "./user-config.ts";
import {
  mentionsPluginData,
  mentionsProjectDir,
  type PluginVariables,
  pluginDataDir,
  pluginEnv,
  substituteDeep,
  substitutePluginPaths,
  substitutePluginVariables,
} from "./variables.ts";

/** One MCP server a plugin defines. */
export interface PluginMcpServer {
  /** "plugin:<plugin>:<server>", as documented. */
  name: string;
  source: CompatSource;
  /** With the plugin variables written in, and them set in a local server's `env`. */
  raw: unknown;
  /** As written, for consent. */
  written: unknown;
  /** Round 9: for a server from an MCP bundle, the bundle and where it is unpacked. */
  bundle?: { file: string; dir: string; digest: string };
  /** Round 9: sensitive values written into it, hidden wherever its command is shown. */
  secrets?: string[];
  /**
   * Round 9 review: the person's values for its `${user_config.*}`. `raw` keeps the references:
   * they are filled in as the `${VAR}` pass runs (../mcp/sources.ts), so no value is expanded.
   */
  userConfig?: UserConfigValues;
}

/** Round 9: one MCP bundle a plugin ships, with the values its server asks for. */
export interface PluginBundle {
  /** The server's name in the bundle's manifest. */
  name: string;
  /** The bundle's path in the plugin's folder, with "/". */
  rel: string;
  options: UserConfigOption[];
  values: UserConfigValues;
  /** Why its server does not start, or null. */
  problem: string | null;
}

/**
 * Round 6: one language server a plugin defines (`.lsp.json`, the manifest's `lspServers`), with
 * the plugin variables written into `command`, `args`, `env` and `workspaceFolder` and set in its
 * environment, as documented.
 */
export interface PluginLspServer {
  /** Its name in the plugin's file. */
  name: string;
  /** The plugin's name (the namespace of its parts). */
  plugin: string;
  /** The file it is defined in; `source.plugin` is the plugin's id. */
  source: CompatSource;
  config: LspServerConfig;
  /** As written, for consent. */
  written: unknown;
}

/**
 * Round 7 follow-up: one workflow script a plugin ships (`workflows/*.js`, or the files and
 * folders the manifest's `workflows` names), run as `/<plugin>:<meta.name>`. The engine reads
 * its `meta` (this package cannot parse a script). Its text is read here, once, and its digest
 * is part of the plugin's code hash, so what runs is exactly what the person's approval of the
 * plugin covers.
 */
export interface PluginWorkflow {
  /** The plugin's name: the namespace its workflows run under. */
  plugin: string;
  /** The file (absolute); `source.plugin` is the plugin's id. */
  path: string;
  /** From the plugin's folder, with "/": its part's name is "Workflow: <rel>". */
  rel: string;
  source: CompatSource;
  /** The script as read with the plugin; null when it could not be read. */
  script: string | null;
  /** Why it cannot run, or null. */
  problem: string | null;
}

export interface ReadPluginInput {
  /** The plugin's folder (absolute): the installed version. */
  root: string;
  /** "name@marketplace": each part's `source.plugin`, and its data folder's name. */
  id: string;
  /** Who installed it, and the scope it is installed or turned on in, for each part's source. */
  origin: CompatSource["origin"];
  scope: CompatSource["scope"];
  /** dawg's data root: `${CLAUDE_PLUGIN_DATA}` is `<storeRoot>/plugins/data/<id>`. */
  storeRoot: string;
  /** For `${CLAUDE_PROJECT_DIR}`; null leaves it as written. */
  projectDir: string | null;
  /**
   * The marketplace entry the plugin was installed from, as written: with `strict` (the
   * default) it adds to the manifest, or is the manifest when the plugin has none.
   */
  entry?: Readonly<Record<string, unknown>> | null;
  /**
   * Round 9: the person's values for its `userConfig` and its bundles' `user_config`. Absent or
   * null: none are set, so references stay as written and required values are missing.
   */
  values?: PluginValuesInput | null;
  /** Round 9: for a bundle's `${HOME}` and the folders under it; default this Mac's home. */
  homeDir?: string;
}

export interface PluginRead {
  id: string;
  root: string;
  /** The namespace of its parts: the manifest's name, else the folder's. */
  name: string;
  version: string | null;
  description: string | null;
  author: string | null;
  defaultEnabled: boolean;
  /** The manifest (absolute), or null when it has none. */
  manifestPath: string | null;
  /** Why it cannot be used at all; empty when it can. Its parts are then left out. */
  problems: string[];
  /** For people: ignored fields, parts dawg does not run, warnings. */
  notes: string[];
  /** Its skills and commands, namespaced. */
  skills: SkillDefinition[];
  agents: AgentDefinition[];
  hooks: HookFile[];
  mcpServers: PluginMcpServer[];
  /** Round 6: its language servers. */
  lspServers: PluginLspServer[];
  /** Folders of output styles (`output-styles/`, or the manifest's `outputStyles`). */
  outputStyleDirs: string[];
  /** Round 7 follow-up: its workflow scripts. */
  workflows: PluginWorkflow[];
  /** Every part, for people: the preview, Settings → Plugins, the report. */
  components: PluginComponent[];
  /**
   * A hash of what consent covers: the parts that run code, as written, and every file in the
   * plugin's folder (the scripts they run). Null when it has no such part.
   */
  codeHash: string | null;
  /** Whether something names `${CLAUDE_PLUGIN_DATA}`: its folder is made before they run. */
  usesData: boolean;
  dataDir: string;
  /** Round 9: the values it asks for (`userConfig`). */
  userConfig: UserConfigOption[];
  /** Round 9: its values in force. A required one missing keeps every part of it from running. */
  config: UserConfigValues;
  /** Round 9: its MCP bundles. */
  bundles: PluginBundle[];
  /** Round 9: the commands in its `bin/` folder. */
  commands: string[];
  /** Round 9 review: each command listed, with the file of the plugin's it runs. */
  binFiles: PluginBinFile[];
  /** Round 9: the plugins it needs. */
  dependencies: PluginDependency[];
  /** Round 9: the sensitive values written into its parts, so a shown command can hide them. */
  secrets: string[];
}

/** Parts a marketplace entry may also give, and how strict mode combines them. */
const COMPONENT_KEYS = [
  "commands",
  "agents",
  "skills",
  "hooks",
  "mcpServers",
  "outputStyles",
  "lspServers",
  // Round 7 follow-up: as the other folders a field replaces.
  "workflows",
] as const;

/** Round 7 follow-up: the most workflow scripts read from one plugin, and the largest file. */
const MAX_PLUGIN_WORKFLOWS = 200;
const MAX_PLUGIN_WORKFLOW_BYTES = 1024 * 1024;

/** Marketplace-only keys of an entry, which are not manifest fields. */
const ENTRY_ONLY_KEYS = new Set([
  "source",
  "category",
  "tags",
  "strict",
  "relevance",
  "headers",
  "headersHelper",
]);

/** The manifest the plugin is read with, an entry's fields combined as documented. */
function combine(
  manifest: ManifestRead,
  entry: Readonly<Record<string, unknown>> | null | undefined,
): { data: Record<string, unknown>; problems: string[] } {
  if (entry === null || entry === undefined) return { data: manifest.data, problems: [] };
  const fromEntry: Record<string, unknown> = Object.fromEntries(
    Object.entries(entry).filter(([key]) => !ENTRY_ONLY_KEYS.has(key)),
  );
  if (!manifest.exists) return { data: fromEntry, problems: [] };
  const data: Record<string, unknown> = { ...manifest.data };
  const strict = entry.strict !== false;
  const entryHas = COMPONENT_KEYS.filter((key) => fromEntry[key] !== undefined);
  if (!strict) {
    const manifestHas = COMPONENT_KEYS.some((key) => manifest.data[key] !== undefined);
    if (entryHas.length > 0 && manifestHas) {
      return { data, problems: [`Plugin ${manifest.name} has conflicting manifests.`] };
    }
    for (const key of entryHas) data[key] = fromEntry[key];
  } else {
    for (const key of entryHas) {
      const theirs = fromEntry[key];
      const ours = data[key];
      if (ours === undefined) data[key] = theirs;
      else if (key === "commands" && isPlainObject(ours) && isPlainObject(theirs)) {
        data[key] = { ...ours, ...theirs };
      } else data[key] = [...pathList(ours), ...pathList(theirs)];
    }
  }
  // Version and the rest: the manifest's win.
  for (const [key, value] of Object.entries(fromEntry)) {
    if (!(COMPONENT_KEYS as readonly string[]).includes(key) && data[key] === undefined) {
      data[key] = value;
    }
  }
  return { data, problems: [] };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function isDir(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** Sub-folders of `dir` that hold a SKILL.md, sorted. */
async function skillFolders(dir: string): Promise<string[]> {
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.sort(compareCodeUnits)) {
    if (await exists(path.join(dir, name, "SKILL.md"))) out.push(path.join(dir, name));
  }
  return out;
}

export function sha256(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    // Not `out[key] = …`: a key named `__proto__` would be left out of the hash (review fix).
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]),
    );
  }
  return value;
}

function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The shell commands a body runs (`` !`cmd` `` and ```` ```! ```` blocks). */
function commandsIn(body: string): string[] {
  return parseInjections(body).flatMap((part) => (part.type === "command" ? [part.command] : []));
}

/** Whether a skill or command is code consent covers: it runs commands or grants tools. */
function skillIsCode(skill: SkillDefinition): boolean {
  return skill.inlineShell || skill.allowedTools.length > 0;
}

class Reader {
  readonly notes: string[] = [];
  readonly problems: string[] = [];
  readonly components: PluginComponent[] = [];
  readonly vars: PluginVariables;
  readonly name: string;
  usesData = false;

  readonly input: ReadPluginInput;
  readonly data: Record<string, unknown>;
  readonly manifest: ManifestRead;
  /** Each skill's and command's `!` commands as written, before the variables: for consent. */
  readonly writtenCommands = new WeakMap<SkillDefinition, string[]>();
  /** Round 9: the person's values for its `userConfig`, set once the schema is read. */
  config: UserConfigValues = { values: {}, sensitiveKeys: new Set(), missing: [], set: [] };
  readonly secrets: string[] = [];
  readonly bundles: PluginBundle[] = [];
  binCommands: string[] = [];
  binFiles: PluginBinFile[] = [];

  constructor(
    input: ReadPluginInput,
    data: Record<string, unknown>,
    manifest: ManifestRead,
    name: string,
  ) {
    this.input = input;
    this.data = data;
    this.manifest = manifest;
    this.name = name;
    this.vars = {
      root: path.resolve(input.root),
      data: pluginDataDir(input.storeRoot, input.id),
      projectDir: input.projectDir,
    };
  }

  get root(): string {
    return this.vars.root;
  }

  source(file: string): CompatSource {
    return {
      path: file,
      origin: this.input.origin,
      scope: this.input.scope,
      plugin: this.input.id,
    };
  }

  /** A manifest path, checked; problems are noted, and an escaping path refuses the plugin. */
  async resolve(value: unknown, component: string, allowDot = false): Promise<string | null> {
    const found = await componentPath(this.root, value, component, { allowDot });
    if (found.ok) return found.path;
    if (found.fatal) this.problems.push(found.problem);
    else this.notes.push(found.problem);
    return null;
  }

  /** Notes that the manifest's key replaces a default folder the plugin also has. */
  async replaced(key: string, folder: string): Promise<void> {
    if (this.data[key] !== undefined && (await isDir(path.join(this.root, folder)))) {
      this.notes.push(`Default ${folder}/ folder is ignored because the manifest sets "${key}".`);
    }
  }

  withVariables(text: string): string {
    if (mentionsPluginData(text)) this.usesData = true;
    return substitutePluginVariables(text, this.vars);
  }

  /** Round 9: text the model reads, with the values written in (a sensitive one as a placeholder). */
  withUserConfig(text: string): string {
    return substituteUserConfig(text, this.config, "placeholder");
  }

  /** Round 9: a note for each `${user_config.*}` in `value` with no value to write in. */
  unsetNotes(value: unknown, values: UserConfigValues = this.config): string[] {
    const unset = userConfigReferences(value).filter(
      (key) => ownValue(values.values, key) === undefined && !values.set.includes(key),
    );
    if (unset.length === 0) return [];
    const names = unset.map((key) => `\${user_config.${key}}`).join(", ");
    return [`Uses ${names}, which has no value yet: it stays as written.`];
  }

  /**
   * Whether `file` may be read: inside the plugin's folder once links are followed. When it is
   * not, a note says so and the file is left alone.
   */
  async contained(file: string): Promise<boolean> {
    if (await insideFolder(file, this.root)) return true;
    this.notes.push(
      `${path.relative(this.root, file)} leads outside the plugin's folder (a link), so it is not read.`,
    );
    return false;
  }

  /** Reads one skill or command file and gives it its namespaced name. */
  async skillFile(
    kind: "skill" | "command",
    file: string,
    defaultName: string,
    overrides?: Record<string, unknown>,
    inline?: string,
  ): Promise<SkillDefinition> {
    const base: SkillDefinition = {
      kind,
      name: defaultName,
      description: "",
      descriptionFrom: "none",
      whenToUse: null,
      argumentHint: null,
      argumentNames: [],
      allowedTools: [],
      disallowedTools: [],
      model: null,
      fork: false,
      userInvocable: true,
      modelInvocable: true,
      body: "",
      path: file,
      dir: kind === "skill" ? path.dirname(file) : path.dirname(file),
      // Read as the person's own, so no project-code note is added: a plugin's code is
      // approved for the plugin as a whole (consent.ts).
      source: { path: file, origin: this.input.origin, scope: "user" },
      status: "loaded",
      notes: [],
      shadowedBy: null,
      inlineShell: false,
    };
    let text = inline;
    if (text === undefined) {
      if (!(await this.contained(file))) {
        return {
          ...base,
          name: `${this.name}:${defaultName}`,
          source: this.source(file),
          status: "invalid",
          notes: ["It leads outside the plugin's folder (a link), so it is not read."],
        };
      }
      const read = await readText(file);
      if (read.kind !== "ok") {
        return {
          ...base,
          name: `${this.name}:${defaultName}`,
          source: this.source(file),
          status: "invalid",
          notes: [read.kind === "missing" ? "The file could not be read." : read.message],
        };
      }
      text = read.text.replace(/\r\n?/g, "\n");
    }
    let def = defineSkill(base, text);
    if (overrides !== undefined) def = applyCommandOverrides(def, overrides);
    const notes = [...def.notes];
    let status: CompatItemStatus = def.status;
    const unset = this.unsetNotes(def.body);
    if (unset.length > 0) {
      notes.push(...unset);
      if (status === "loaded") status = "partly-supported";
    }
    // The plugin's folders are written in now; the project's folder when the skill is used, after
    // its `!` commands are found. Whether it runs commands is judged on the body as it will be
    // used, so a folder's name cannot add one unseen.
    if (mentionsPluginData(def.body)) this.usesData = true;
    let body = substitutePluginPaths(def.body, this.vars);
    // Round 9: the person's values go into the text, never into a command the skill runs (a
    // shell would read a value as code): when writing them in would change its commands, the
    // text keeps its references.
    const filled = this.withUserConfig(body);
    if (filled !== body) {
      if (commandsIn(filled).join("\0") === commandsIn(body).join("\0")) body = filled;
      else {
        notes.push(
          "Its ${user_config.*} values are not written in: one is inside a command it runs, or would add one.",
        );
      }
    }
    const out: SkillDefinition = {
      ...def,
      name: `${this.name}:${def.name}`,
      body,
      source: this.source(file),
      status,
      notes,
      inlineShell: def.inlineShell || commandsIn(body).length > 0,
    };
    this.writtenCommands.set(out, commandsIn(def.body));
    return out;
  }

  async skills(): Promise<SkillDefinition[]> {
    const out: SkillDefinition[] = [];
    const folders: string[] = [];
    const skillsDir = path.join(this.root, "skills");
    if (await isDir(skillsDir)) folders.push(...(await skillFolders(skillsDir)));
    else if (this.data.skills === undefined && (await exists(path.join(this.root, "SKILL.md")))) {
      // A plugin that is one skill: SKILL.md at its root.
      folders.push(this.root);
    }
    for (const value of pathList(this.data.skills)) {
      const dir = await this.resolve(value, "skills", true);
      if (dir === null) continue;
      if (await exists(path.join(dir, "SKILL.md"))) folders.push(dir);
      else folders.push(...(await skillFolders(dir)));
    }
    const seen = new Set<string>();
    for (const folder of folders) {
      if (seen.has(folder)) continue;
      seen.add(folder);
      out.push(await this.skillFile("skill", path.join(folder, "SKILL.md"), path.basename(folder)));
    }
    return out;
  }

  async commands(): Promise<SkillDefinition[]> {
    const out: SkillDefinition[] = [];
    const value = this.data.commands;
    await this.replaced("commands", "commands");
    const readFolder = async (dir: string) => {
      for (const file of await listFiles(dir, ".md")) {
        const rel = path.relative(dir, file).replace(/\.md$/i, "").split(path.sep).join(":");
        out.push(await this.skillFile("command", file, rel));
      }
    };
    if (value === undefined) {
      const dir = path.join(this.root, "commands");
      if (await isDir(dir)) await readFolder(dir);
      return out;
    }
    if (isPlainObject(value)) {
      // Named commands: each a file (`source`) or text (`content`), with fields that win.
      for (const [name, spec] of Object.entries(value)) {
        if (!isPlainObject(spec)) {
          this.notes.push(`commands.${name} should be an object with “source” or “content”.`);
          continue;
        }
        if (typeof spec.content === "string") {
          out.push(await this.skillFile("command", this.manifest.path, name, spec, spec.content));
          continue;
        }
        const file = await this.resolve(spec.source, `commands.${name}`);
        if (file !== null) out.push(await this.skillFile("command", file, name, spec));
      }
      return out;
    }
    for (const entry of pathList(value)) {
      const found = await this.resolve(entry, "commands");
      if (found === null) continue;
      if (await isDir(found)) await readFolder(found);
      else out.push(await this.skillFile("command", found, path.basename(found, ".md")));
    }
    return out;
  }

  async agentFile(file: string, segments: readonly string[]): Promise<AgentDefinition> {
    const base = emptyAgent(file, this.source(file));
    const stem = path.basename(file).replace(/\.md$/i, "");
    if (!(await this.contained(file))) {
      return {
        ...base,
        name: [this.name, ...segments, stem].join(":"),
        status: "invalid",
        notes: ["It leads outside the plugin's folder (a link), so it is not read."],
      };
    }
    const read = await readFrontMatter(file);
    let def: AgentDefinition;
    const fallback = {
      name: stem,
      description: `Agent from ${this.name} plugin`,
    };
    if (read.kind === "missing") {
      def = { ...base, status: "invalid", notes: ["The file could not be read."] };
    } else if (read.kind === "invalid") {
      // Documented: an agent whose front matter cannot be read still loads, named after its file.
      const text = await readText(file);
      const body = text.kind === "ok" ? text.text.replace(/^---\n[\s\S]*?\n---\n?/, "") : "";
      def = defineAgent(base, fallback, body);
      def = { ...def, notes: [read.message, ...def.notes] };
    } else {
      const fields = { ...fallback, ...(read.fields ?? {}) };
      def = defineAgent(base, fields, read.body);
    }
    if (def.status === "invalid") {
      return { ...def, name: [this.name, ...segments, def.name].join(":") };
    }
    const notes = [...def.notes];
    const ignored: string[] = [];
    if (def.permissionMode !== null) ignored.push("permissionMode");
    if (def.hooks.length > 0) ignored.push("hooks");
    if (def.mcpServers.length > 0) ignored.push("mcpServers");
    if (def.initialPrompt !== null) ignored.push("initialPrompt");
    for (const key of ignored) {
      notes.push(`${key} is ignored in a plugin's agent, as documented.`);
    }
    return {
      ...def,
      name: [this.name, ...segments, def.name].join(":"),
      permissionMode: null,
      hooks: [],
      mcpServers: [],
      initialPrompt: null,
      // An agent's prompt never runs `!` commands (only skills and commands do), so all three
      // variables are written in here, and the person's values (round 9).
      prompt: this.withUserConfig(this.withVariables(def.prompt)),
      notes: [...notes, ...this.unsetNotes(def.prompt)],
    };
  }

  async agents(): Promise<AgentDefinition[]> {
    const out: AgentDefinition[] = [];
    await this.replaced("agents", "agents");
    if (this.data.agents === undefined) {
      const dir = path.join(this.root, "agents");
      if (!(await isDir(dir))) return out;
      for (const file of await listFiles(dir, ".md")) {
        const segments = path.relative(dir, path.dirname(file)).split(path.sep).filter(Boolean);
        out.push(await this.agentFile(file, segments));
      }
      return out;
    }
    for (const entry of pathList(this.data.agents)) {
      const found = await this.resolve(entry, "agents");
      if (found === null) continue;
      if (await isDir(found)) {
        for (const file of await listFiles(found, ".md", { recursive: false })) {
          out.push(await this.agentFile(file, []));
        }
      } else if (found.toLowerCase().endsWith(".md")) out.push(await this.agentFile(found, []));
      else
        this.notes.push(
          `agents lists ${path.relative(this.root, found)}, which is not a .md file.`,
        );
    }
    return out;
  }

  /** One hooks object (event to matcher groups) from `file`, as a hook file of the plugin's. */
  hookFile(file: string, value: unknown, where: string): HookFile {
    const parsed = parseHooksValue(value, this.source(file));
    // Round 9: and CLAUDE_PLUGIN_OPTION_<KEY> for each of the person's values, as documented.
    const env = { ...pluginEnv(this.vars), ...userConfigEnv(this.config) };
    const hooks: HookDefinition[] = parsed.hooks.flatMap((hook) => {
      const { handler } = hook;
      // Round 9: documented, a shell command may not name ${user_config.*}: the shell would read
      // the value as code. The hook does not run, and says why.
      if (handler.args === null && userConfigReferences(handler.command).length > 0) {
        this.components.push(
          other(`Hook: ${hookName(hook)}`, "invalid", [
            "Its shell command names ${user_config.*}, which dawg never writes into a command a shell reads. Pass the value in args, or read CLAUDE_PLUGIN_OPTION_<KEY> from the environment.",
          ]),
        );
        return [];
      }
      const sub = (text: string | null) => (text === null ? null : this.withVariables(text));
      const headers: Record<string, string> = {};
      for (const [key, val] of Object.entries(handler.headers))
        headers[key] = this.withVariables(val);
      // A command run by the shell is left as written: the shell reads ${CLAUDE_PLUGIN_ROOT} and
      // the others from the environment set below, so a folder's name is never read as shell
      // code. A program run directly (with args) gets them written in, as no shell reads them.
      const shellForm = handler.args === null;
      if (shellForm && handler.command !== null && mentionsPluginData(handler.command)) {
        this.usesData = true;
      }
      return {
        ...hook,
        location: `${where}${hook.location.replace(/^hooks/, "")}`,
        handler: {
          ...handler,
          command: shellForm ? handler.command : sub(handler.command),
          // Round 9: a program's arguments get the person's values, as documented: no shell
          // reads them.
          args:
            handler.args === null
              ? null
              : handler.args.map((arg) =>
                  substituteUserConfig(this.withVariables(arg), this.config, "all"),
                ),
          url: sub(handler.url),
          headers,
          env,
        },
      };
    });
    return {
      source: this.source(file),
      exists: true,
      hooks,
      disableAllHooks: null,
      allowedHttpHookUrls: null,
      httpHookAllowedEnvVars: null,
      problems: parsed.problems,
    };
  }

  async hooks(): Promise<HookFile[]> {
    const out: HookFile[] = [];
    const readFile = async (file: string, label: string) => {
      if (!(await this.contained(file))) return;
      const read = await readJson(file);
      if (read.kind === "missing") return;
      if (read.kind === "invalid") {
        this.notes.push(`${label}: ${read.message}`);
        return;
      }
      if (!isPlainObject(read.data) || !isPlainObject(read.data.hooks)) {
        this.notes.push(`${label} should hold a “hooks” object, as documented.`);
        return;
      }
      out.push(this.hookFile(file, read.data.hooks, label));
    };
    await readFile(path.join(this.root, "hooks", "hooks.json"), "hooks/hooks.json");
    const value = this.data.hooks;
    const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
    for (const entry of entries) {
      if (typeof entry === "string") {
        const file = await this.resolve(entry, "hooks");
        if (file !== null) await readFile(file, entry);
      } else if (isPlainObject(entry)) {
        // Inline in the manifest: the events themselves (a "hooks" wrapper is read too).
        const events =
          Object.keys(entry).length === 1 && isPlainObject(entry.hooks) ? entry.hooks : entry;
        out.push(this.hookFile(this.manifest.path, events, "plugin.json hooks"));
      } else {
        this.notes.push("hooks should be a path, an object of events, or a list of them.");
      }
    }
    return out;
  }

  async mcpServers(): Promise<PluginMcpServer[]> {
    const found = new Map<string, PluginMcpServer>();
    const add = (servers: unknown, file: string, label: string) => {
      if (!isPlainObject(servers)) {
        this.notes.push(`${label} should map server names to their definitions.`);
        return;
      }
      for (const [name, written] of Object.entries(servers)) {
        // Round 9: documented, headersHelper (a shell command) may not name ${user_config.*}.
        if (isPlainObject(written) && userConfigReferences(written.headersHelper).length > 0) {
          found.delete(name);
          this.components.push(
            other(`MCP server: plugin:${this.name}:${name}`, "invalid", [
              "Its headersHelper names ${user_config.*}, which dawg never writes into a command a shell reads.",
            ]),
          );
          continue;
        }
        let raw = substituteDeep(written, this.vars);
        if (mentionsPluginData(written)) this.usesData = true;
        if (isPlainObject(raw) && typeof raw.command === "string" && raw.url === undefined) {
          // Documented: a local server's environment has the plugin variables set.
          const env = isPlainObject(raw.env) ? raw.env : {};
          raw = { ...raw, env: { ...pluginEnv(this.vars), ...env } };
        }
        found.set(name, {
          name: `plugin:${this.name}:${name}`,
          source: this.source(file),
          raw,
          written,
          secrets: sensitiveTexts(this.config),
          userConfig: this.config,
        });
      }
    };
    const readFile = async (file: string, label: string) => {
      if (!(await this.contained(file))) return;
      const read = await readJson(file);
      if (read.kind === "missing") return;
      if (read.kind === "invalid") {
        this.notes.push(`${label}: ${read.message}`);
        return;
      }
      if (!isPlainObject(read.data)) {
        this.notes.push(`${label} should hold a JSON object.`);
        return;
      }
      // With or without the "mcpServers" key, as documented.
      add(isPlainObject(read.data.mcpServers) ? read.data.mcpServers : read.data, file, label);
    };
    await readFile(path.join(this.root, ".mcp.json"), ".mcp.json");
    const value = this.data.mcpServers;
    const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
    for (const entry of entries) {
      if (typeof entry === "string") {
        if (/^https?:\/\//i.test(entry)) {
          this.components.push(
            other(`MCP bundle: ${entry}`, "not-supported", [
              "dawg does not download MCP bundles from a link: the bundle has to be in the plugin's folder.",
            ]),
          );
          continue;
        }
        if (/\.(mcpb|dxt)$/i.test(entry)) {
          await this.bundle(entry, found);
          continue;
        }
        const file = await this.resolve(entry, "mcpServers");
        if (file !== null) await readFile(file, entry);
      } else if (isPlainObject(entry)) {
        add(entry, this.manifest.path, "plugin.json mcpServers");
      } else {
        this.notes.push("mcpServers should be a path, an object of servers, or a list of them.");
      }
    }
    return [...found.values()];
  }

  /**
   * Round 9: one MCP bundle (./bundles.ts): its server, with its own values written in, or a part
   * saying why it does not start (a required value missing: documented, only that server waits).
   */
  async bundle(entry: string, found: Map<string, PluginMcpServer>): Promise<void> {
    const file = await this.resolve(entry, "mcpServers");
    if (file === null || !(await this.contained(file))) return;
    const read = await readBundle(
      file,
      this.input.storeRoot,
      this.input.id,
      this.input.homeDir ?? os.homedir(),
    );
    if (!read.ok) {
      this.components.push(other(`MCP bundle: ${entry}`, "invalid", [read.problem]));
      return;
    }
    const bundle = read.bundle;
    const given = this.input.values;
    const secrets =
      given === undefined || given === null || given.secrets === null
        ? null
        : (ownValue(given.secrets.mcpServers, bundle.name) ?? {});
    const values = valuesInForce(
      bundle.options,
      ownValue(given?.saved?.mcpServers, bundle.name),
      secrets,
    );
    const rel = path.relative(this.root, file).split(path.sep).join("/");
    const serverName = `plugin:${this.name}:${bundle.name}`;
    const problem =
      values.missing.length > 0
        ? `Bundled MCP server "${bundle.name}" was not started: it needs configuration.`
        : null;
    this.bundles.push({ name: bundle.name, rel, options: bundle.options, values, problem });
    const hidden = sensitiveTexts(values);
    this.secrets.push(...hidden);
    if (problem !== null) {
      found.delete(bundle.name);
      this.components.push(other(`MCP server: ${serverName}`, "invalid", [problem]));
      return;
    }
    const config = bundle.config;
    const env = isPlainObject(config.env) ? config.env : {};
    found.set(bundle.name, {
      name: serverName,
      source: this.source(file),
      raw: { command: config.command, args: config.args, env: { ...pluginEnv(this.vars), ...env } },
      // For consent: the bundle's bytes, by their digest (its file is one of the plugin's too).
      written: { bundle: rel, digest: bundle.digest },
      bundle: { file, dir: bundle.dir, digest: bundle.digest },
      secrets: hidden,
      userConfig: values,
    });
  }

  /**
   * Round 6: LSP servers. `.lsp.json` at the plugin's root first, then each of the manifest's
   * entries in order; a later server of the same name replaces one before. A file (or inline map)
   * with an invalid entry is skipped whole, as documented.
   */
  async lspServers(): Promise<PluginLspServer[]> {
    const found = new Map<string, PluginLspServer>();
    const add = (servers: unknown, file: string, label: string) => {
      if (!isPlainObject(servers)) {
        this.notes.push(`${label} should map language server names to their configurations.`);
        return;
      }
      const parsed: PluginLspServer[] = [];
      for (const [name, written] of Object.entries(servers)) {
        const read = parseLspServerConfig(name, written);
        if (!read.ok) {
          this.notes.push(`${label} is skipped: ${read.problem}`);
          return;
        }
        if (mentionsPluginData(written)) this.usesData = true;
        const config = read.config;
        // Round 9: and the person's values, as documented (the LSP engineer leaves this here).
        const sub = (text: string) =>
          substituteUserConfig(substitutePluginVariables(text, this.vars), this.config, "all");
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(config.env)) env[key] = sub(value);
        parsed.push({
          name,
          plugin: this.name,
          source: this.source(file),
          config: {
            ...config,
            command: sub(config.command),
            args: config.args.map(sub),
            // Documented: the server's environment has the plugin variables set.
            env: { ...pluginEnv(this.vars), ...env },
            workspaceFolder: config.workspaceFolder === null ? null : sub(config.workspaceFolder),
            initializationOptions: substituteUserConfigDeep(
              config.initializationOptions,
              this.config,
            ),
            settings: substituteUserConfigDeep(config.settings, this.config),
          },
          written,
        });
      }
      for (const server of parsed) found.set(server.name, server);
    };
    const readFile = async (file: string, label: string) => {
      if (!(await this.contained(file))) return;
      const read = await readJson(file);
      if (read.kind === "missing") return;
      if (read.kind === "invalid") {
        this.notes.push(`${label}: ${read.message}`);
        return;
      }
      add(read.data, file, label);
    };
    await readFile(path.join(this.root, ".lsp.json"), ".lsp.json");
    const value = this.data.lspServers;
    for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      if (typeof entry === "string") {
        const file = await this.resolve(entry, "lspServers");
        if (file !== null) await readFile(file, entry);
      } else if (isPlainObject(entry)) {
        add(entry, this.manifest.path, "plugin.json lspServers");
      } else {
        this.notes.push("lspServers should be a path, an object of servers, or a list of them.");
      }
    }
    return [...found.values()];
  }

  async outputStyleDirs(): Promise<string[]> {
    await this.replaced("outputStyles", "output-styles");
    const dirs: string[] = [];
    if (this.data.outputStyles === undefined) {
      const dir = path.join(this.root, "output-styles");
      if (await isDir(dir)) dirs.push(dir);
    } else {
      for (const entry of pathList(this.data.outputStyles)) {
        const found = await this.resolve(entry, "outputStyles");
        if (found !== null && (await isDir(found))) dirs.push(found);
      }
    }
    // The styles' loader reads every file in a folder it is given, so a folder holding a link
    // that leads outside the plugin is not given to it at all.
    const kept: string[] = [];
    for (const dir of dirs) {
      const files = await listFiles(dir, ".md", { recursive: false });
      let inside = await this.contained(dir);
      for (const file of files) {
        if (inside && !(await this.contained(file))) inside = false;
      }
      if (!inside) {
        this.notes.push(
          `${path.relative(this.root, dir) || "."} holds a link that leads outside the plugin, so its output styles are left out.`,
        );
        continue;
      }
      kept.push(dir);
      for (const file of files) {
        this.components.push(
          other(`Output style: ${path.basename(file, ".md")}`, "partly-supported", [
            "Offered as an output style under its own name, without the plugin's name before it.",
          ]),
        );
      }
    }
    return kept;
  }

  /**
   * Round 7 follow-up: the plugin's workflow scripts. `workflows/*.js` by default; the manifest's
   * `workflows` (files or folders, `./` paths inside the plugin) replaces that folder, as
   * documented. A link is not followed, as for a saved workflow: a script is what is in the
   * plugin's own files.
   */
  async workflows(): Promise<PluginWorkflow[]> {
    await this.replaced("workflows", "workflows");
    const files: string[] = [];
    const fromFolder = async (dir: string) => {
      files.push(
        ...(await listFiles(dir, ".js", { recursive: false, limit: MAX_PLUGIN_WORKFLOWS })),
      );
    };
    if (this.data.workflows === undefined) {
      const dir = path.join(this.root, "workflows");
      if (await isDir(dir)) await fromFolder(dir);
    } else {
      for (const entry of pathList(this.data.workflows).slice(0, MAX_PLUGIN_WORKFLOWS)) {
        if (files.length >= MAX_PLUGIN_WORKFLOWS) break;
        const found = await this.resolve(entry, "workflows");
        if (found === null) continue;
        if (await isDir(found)) await fromFolder(found);
        else if (found.endsWith(".js")) files.push(found);
        else
          this.notes.push(
            `workflows should name .js files or folders of them: ${String(entry).slice(0, 200)}`,
          );
      }
    }
    const out: PluginWorkflow[] = [];
    for (const file of [...new Set(files)].slice(0, MAX_PLUGIN_WORKFLOWS)) {
      const rel = path.relative(this.root, file).split(path.sep).join("/");
      const workflow: PluginWorkflow = {
        plugin: this.name,
        path: file,
        rel,
        source: this.source(file),
        script: null,
        problem: null,
      };
      out.push(workflow);
      const info = await lstat(file).catch(() => null);
      if (info === null) {
        workflow.problem = "The file could not be read.";
      } else if (info.isSymbolicLink()) {
        workflow.problem = "It is a symbolic link, which dawg does not follow for a workflow.";
      } else if (!info.isFile()) {
        workflow.problem = "It is not a file.";
      } else if (info.size > MAX_PLUGIN_WORKFLOW_BYTES) {
        workflow.problem = "It is too large to be a workflow script.";
      } else if (!(await this.contained(file))) {
        workflow.problem = "It leads outside the plugin's folder (a link), so it is not read.";
      } else {
        const read = await readText(file);
        if (read.kind === "ok") workflow.script = read.text;
        else
          workflow.problem = read.kind === "missing" ? "The file could not be read." : read.message;
      }
      this.components.push({
        kind: "other",
        name: `Workflow: ${rel}`,
        detail: "",
        status: workflow.problem === null ? "loaded" : "invalid",
        notes:
          workflow.problem === null
            ? [
                `Runs as /${this.name}:<its meta.name>, with the text after the command as its args; the model can also run it by that name with the Workflow tool. Each run asks first as your permission mode says.`,
              ]
            : [workflow.problem],
        code: true,
      });
    }
    return out;
  }

  /**
   * Round 9: `bin/`. Its executables go on the PATH of the Bash tool's commands while the plugin
   * is on and approved, after the person's own folders (documented: a plugin cannot shadow `git`
   * or `ls`). Each command is listed, so approving the plugin names what it adds.
   */
  async bin(): Promise<void> {
    const dir = path.join(this.root, "bin");
    if (!(await isDir(dir)) || !(await this.contained(dir))) return;
    const names: string[] = [];
    const files: PluginBinFile[] = [];
    const skipped: string[] = [];
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
      const file = path.join(dir, entry.name);
      // A name a shell can type and people can read: no blanks, control characters or "/".
      if (!/^[A-Za-z0-9_+][A-Za-z0-9._+-]*$/.test(entry.name) || entry.name.length > 128) {
        skipped.push(entry.name.slice(0, 40));
        continue;
      }
      const info = await stat(file).catch(() => null);
      if (info === null || !info.isFile() || (info.mode & 0o111) === 0) continue;
      // The file it runs, a link followed: one of the plugin's own, or it is not added.
      const real = await realpath(file).catch(() => null);
      if (real === null || !(await insideFolder(real, this.root))) {
        skipped.push(entry.name);
        continue;
      }
      names.push(entry.name);
      files.push({ name: entry.name, file: real });
      if (names.length >= 200) break;
    }
    this.binCommands = names;
    this.binFiles = files;
    const notes =
      names.length === 0
        ? ["It holds no executable files."]
        : [
            "While the plugin is on and approved, these are on the PATH of the commands the Bash tool runs, after your own folders: a command you already have keeps its meaning.",
          ];
    if (skipped.length > 0) {
      notes.push(
        `Not added (a name dawg does not use, or a link outside the plugin): ${skipped.join(", ")}.`,
      );
    }
    this.components.push({
      kind: "other",
      name: "Commands in bin/",
      detail: names.join(", "),
      status: "loaded",
      notes,
      code: names.length > 0,
    });
  }

  /** Folders and files dawg does not run, listed so nothing is dropped silently. */
  async others(): Promise<void> {
    await this.bin();
    const checks: [string, string, string][] = [
      ["themes", "Themes", "Themes are not supported: dawg has its own appearance settings."],
      ["monitors", "Monitors", "Monitors are not supported yet."],
      [
        "settings.json",
        "Plugin settings (settings.json)",
        "A plugin's default settings are not read yet.",
      ],
    ];
    for (const [rel, name, why] of checks) {
      if (await exists(path.join(this.root, rel))) {
        this.components.push(other(name, "not-supported", [why]));
      }
    }
  }
}

function other(name: string, status: CompatItemStatus, notes: string[]): PluginComponent {
  return { kind: "other", name, detail: "", status, notes, code: false };
}

/** Overrides a manifest's named command gives: description, argumentHint, model, allowedTools. */
function applyCommandOverrides(
  def: SkillDefinition,
  spec: Record<string, unknown>,
): SkillDefinition {
  const out = { ...def };
  if (typeof spec.description === "string") {
    out.description = spec.description;
    out.descriptionFrom = "front-matter";
  }
  if (typeof spec.argumentHint === "string") out.argumentHint = spec.argumentHint;
  if (typeof spec.model === "string") out.model = spec.model;
  if (Array.isArray(spec.allowedTools)) {
    out.allowedTools = spec.allowedTools.filter((t): t is string => typeof t === "string");
  } else if (typeof spec.allowedTools === "string") {
    out.allowedTools = spec.allowedTools.split(/[,\s]+/).filter(Boolean);
  }
  return out;
}

function hookName(hook: HookDefinition): string {
  return hook.matcher === null || hook.matcher === "" || hook.matcher === "*"
    ? hook.event
    : `${hook.event} (${hook.matcher})`;
}

/** For people: what an http hook sends besides the event, as written. */
function httpNotes(hook: HookDefinition): string[] {
  const raw = hook.handler.raw;
  const notes: string[] = [];
  if (isPlainObject(raw.headers)) {
    const headers = Object.entries(raw.headers).map(([key, value]) => `${key}: ${String(value)}`);
    if (headers.length > 0) notes.push(`Sends these headers: ${oneLine(headers.join("; "))}`);
  }
  if (hook.handler.allowedEnvVars.length > 0) {
    notes.push(
      `Its headers may read these environment variables: ${hook.handler.allowedEnvVars.join(", ")}`,
    );
  }
  return notes;
}

/** The target a hook shows people: as written, before the variables are filled in. */
function writtenTarget(hook: HookDefinition): string {
  const raw = hook.handler.raw;
  if (typeof raw.command === "string") {
    const args = Array.isArray(raw.args) ? raw.args.filter((a) => typeof a === "string") : [];
    return [raw.command, ...args].join(" ");
  }
  if (typeof raw.url === "string") return raw.url;
  return hook.handler.target;
}

function serverTarget(written: unknown): string {
  if (!isPlainObject(written)) return "";
  if (typeof written.url === "string") return written.url.split("?")[0] ?? "";
  if (typeof written.command === "string") {
    const args = Array.isArray(written.args)
      ? written.args.filter((a): a is string => typeof a === "string")
      : [];
    return [written.command, ...args].join(" ");
  }
  return "";
}

/**
 * Reads one plugin. Never throws: a plugin that cannot be used comes back with `problems`, and
 * nothing of it runs.
 */
export async function readPlugin(input: ReadPluginInput): Promise<PluginRead> {
  const root = path.resolve(input.root);
  const idParts = splitPluginId(input.id);
  const entryName =
    input.entry !== null && input.entry !== undefined && typeof input.entry.name === "string"
      ? input.entry.name
      : undefined;
  // Without a manifest the plugin is named as its install is (the entry's or the id's name),
  // never after the folder it sits in, which is a version ("1.0.0") in the cache.
  const manifest = await readManifest(root, entryName ?? idParts?.name);
  const combined = combine(manifest, input.entry);
  const data = combined.data;
  const name =
    manifest.exists || typeof data.name !== "string" || data.name.trim() === ""
      ? manifest.name
      : data.name.trim();
  const reader = new Reader(input, data, manifest, name);
  reader.notes.push(...manifest.notes);
  reader.problems.push(...manifest.problems, ...combined.problems);
  // Its id names folders (its data, dawg's copy), so both halves must be safe names.
  if (idParts === null || !isSafeName(idParts.name) || !isSafeName(idParts.marketplace)) {
    reader.problems.push(
      `The plugin's id “${shownName(input.id)}” is not one dawg can use: its name and marketplace may hold only letters, digits, “.”, “_” and “-”.`,
    );
  }
  if (name !== manifest.name) {
    const problem = pluginNameProblem(name);
    if (problem !== null) reader.problems.push(`${problem}.`);
  }
  // Round 9: the values it asks for (a schema that cannot be read refuses it, as documented),
  // the person's values, and the plugins it needs.
  const schema = readUserConfigSchema(data.userConfig, "userConfig", true);
  reader.problems.push(...schema.problems);
  const given = input.values;
  reader.config = valuesInForce(
    schema.options,
    given?.saved,
    given === undefined || given === null || given.secrets === null ? null : given.secrets.options,
  );
  reader.secrets.push(...sensitiveTexts(reader.config));
  const dependencies = readDependencies(data.dependencies);
  reader.problems.push(...dependencies.problems);
  const text = manifestText(data);
  const result: PluginRead = {
    id: input.id,
    root,
    name,
    version: text.version,
    description: text.description,
    author: text.author,
    defaultEnabled: defaultEnabled(data),
    manifestPath: manifest.exists ? manifest.path : null,
    problems: reader.problems,
    notes: reader.notes,
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    lspServers: [],
    outputStyleDirs: [],
    workflows: [],
    components: reader.components,
    codeHash: null,
    usesData: false,
    dataDir: reader.vars.data,
    userConfig: schema.options,
    config: reader.config,
    bundles: reader.bundles,
    commands: [],
    binFiles: [],
    dependencies: dependencies.dependencies,
    secrets: reader.secrets,
  };
  if (!(await isDir(root))) {
    reader.problems.push(`The plugin's folder is missing: ${root}`);
    return result;
  }
  if (reader.problems.length > 0) return result;

  const skills = await reader.skills();
  const commands = await reader.commands();
  const agents = await reader.agents();
  const hooks = await reader.hooks();
  const servers = await reader.mcpServers();
  const lspServers = await reader.lspServers();
  const styleDirs = await reader.outputStyleDirs();
  const workflows = await reader.workflows();
  await reader.others();
  if (reader.problems.length > 0) return result;

  // One name, one part: the first keeps it (skills before commands, as for the person's files).
  const taken = new Map<string, string>();
  const named = [...skills, ...commands].map((def) => {
    if (def.status === "invalid") return def;
    const key = def.name.toLowerCase();
    const holder = taken.get(key);
    if (holder === undefined) {
      taken.set(key, def.path);
      return def;
    }
    return {
      ...def,
      shadowedBy: holder,
      notes: [
        ...def.notes,
        `Not used: ${path.relative(root, holder)} in this plugin is also named “${def.name}”.`,
      ],
    };
  });
  const agentNames = new Map<string, string>();
  const namedAgents = agents.map((def) => {
    if (def.status === "invalid") return def;
    const holder = agentNames.get(def.name);
    if (holder === undefined) {
      agentNames.set(def.name, def.path);
      return def;
    }
    return {
      ...def,
      shadowedBy: holder,
      notes: [
        ...def.notes,
        `Not used: ${path.relative(root, holder)} in this plugin is also named “${def.name}”.`,
      ],
    };
  });

  const parts: PluginComponent[] = [];
  for (const def of named) {
    parts.push({
      kind: def.kind,
      name: `/${def.name}`,
      detail: def.description.replace(/\s+/g, " ").trim(),
      status: def.shadowedBy === null ? def.status : "invalid",
      notes: def.notes,
      code: skillIsCode(def),
    });
  }
  for (const def of namedAgents) {
    parts.push({
      kind: "agent",
      name: def.name,
      detail: def.description.replace(/\s+/g, " ").trim(),
      status: def.shadowedBy === null ? def.status : "invalid",
      notes: def.notes,
      code: toolGrants(def).length > 0,
    });
  }
  for (const file of hooks) {
    for (const hook of file.hooks) {
      const support = hookSupport(hook);
      parts.push({
        kind: "hook",
        name: hookName(hook),
        detail: oneLine(writtenTarget(hook)),
        status: support.status,
        notes: [...support.notes, ...httpNotes(hook)],
        code: true,
      });
    }
    for (const problem of file.problems) reader.notes.push(`${problem.key}: ${problem.message}`);
  }
  for (const server of servers) {
    const unset = reader.unsetNotes(server.written);
    parts.push({
      kind: "mcp-server",
      name: server.name,
      detail: oneLine(
        server.bundle === undefined
          ? serverTarget(server.written)
          : `MCP bundle ${(server.written as { bundle: string }).bundle}`,
      ),
      status: unset.length > 0 ? "partly-supported" : "loaded",
      notes: unset,
      code: true,
    });
  }
  for (const server of lspServers) {
    const unset = reader.unsetNotes(server.written);
    // Round 6 review: a command that names the project's folder runs the project's own files.
    const written = isPlainObject(server.written) ? server.written : {};
    const runsProject = mentionsProjectDir([written.command, written.args]);
    parts.push({
      kind: "other",
      name: `Language server: ${server.name}`,
      detail: oneLine(
        hideSecrets(commandLine(server.config.command, server.config.args), reader.secrets),
      ),
      status: unset.length > 0 ? "partly-supported" : "loaded",
      notes: [
        `For ${Object.keys(server.config.extensionToLanguage).join(", ")} files. It starts when one is read or edited.`,
        ...(runsProject
          ? [
              "Its command runs files from the project's folder (${CLAUDE_PROJECT_DIR}). Approving the plugin does not cover them: they are the project's code, and they can change without dawg asking again.",
            ]
          : []),
        "A language server may run the project's own code and fetch its dependencies over the network.",
        ...unset,
        ...(server.config.transport === "socket"
          ? ['Its transport is "socket"; dawg runs it over stdio, as Claude Code does.']
          : []),
      ],
      code: true,
    });
  }
  // Parts dawg runs first, then what it only lists.
  result.components = [...parts, ...reader.components];

  const code = {
    hooks: hooks.flatMap((file) =>
      file.hooks.map((hook) => ({
        event: hook.event,
        matcher: hook.matcher,
        handler: hook.handler.raw,
      })),
    ),
    mcpServers: Object.fromEntries(servers.map((server) => [server.name, server.written])),
    skills: named
      .filter((def) => def.status !== "invalid" && def.shadowedBy === null && skillIsCode(def))
      .map((def) => ({
        kind: def.kind,
        name: def.name,
        commands: reader.writtenCommands.get(def) ?? commandsIn(def.body),
        allowedTools: def.allowedTools,
      })),
    agents: namedAgents
      .filter((def) => def.status !== "invalid" && def.shadowedBy === null)
      .flatMap((def) => {
        const grants = toolGrants(def);
        return grants.length === 0 ? [] : [{ name: def.name, grants }];
      }),
  };
  // Round 6: a plugin's language servers are code consent covers. Named only when it has some,
  // so the hash of a plugin without them is what it was.
  const codeWithLsp =
    lspServers.length === 0
      ? code
      : {
          ...code,
          lspServers: Object.fromEntries(lspServers.map((server) => [server.name, server.written])),
        };
  // Round 7 follow-up: its workflows are code too, each by the digest of the text read above, so
  // the approval covers exactly the script that runs (a file changed while the plugin was read
  // gives a hash nobody approved). Named only when it has some, so other plugins' hashes stay.
  const codeWithWorkflows =
    workflows.length === 0
      ? codeWithLsp
      : {
          ...codeWithLsp,
          workflows: workflows.map((w) => ({
            path: w.rel,
            script: w.script === null ? null : sha256(w.script),
          })),
        };
  // Round 9: the commands its bin/ adds to the PATH are code too. Named only when it has some, so
  // other plugins' hashes stay (one with a bin/ is asked again: its commands now run).
  const codeWithBin =
    reader.binCommands.length === 0
      ? codeWithWorkflows
      : { ...codeWithWorkflows, bin: reader.binCommands };
  const hasCode =
    reader.binCommands.length > 0 ||
    code.hooks.length > 0 ||
    servers.length > 0 ||
    lspServers.length > 0 ||
    workflows.length > 0 ||
    code.skills.length > 0 ||
    code.agents.length > 0;
  // What those parts run is mostly the plugin's own files, so consent covers every one of them.
  let files: string | null = null;
  if (hasCode) {
    const found = await pluginFiles(root);
    files = found.hash;
    if (found.linksOutside.length > 0) {
      const shown = found.linksOutside.slice(0, 3).join(", ");
      const more =
        found.linksOutside.length > 3 ? ` and ${found.linksOutside.length - 3} more` : "";
      reader.notes.push(
        `Links that lead outside the plugin's folder: ${shown}${more}. Approving the plugin covers where they point, not what is there.`,
      );
    }
  }

  result.skills = named;
  result.agents = namedAgents;
  result.hooks = hooks;
  result.mcpServers = servers;
  result.lspServers = lspServers;
  result.outputStyleDirs = styleDirs;
  result.workflows = workflows;
  result.codeHash = hasCode ? sha256(JSON.stringify(sortKeys({ ...codeWithBin, files }))) : null;
  result.usesData = reader.usesData;
  result.commands = reader.binCommands;
  result.binFiles = reader.binFiles;
  return result;
}
