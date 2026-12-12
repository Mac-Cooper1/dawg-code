// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugin hooks write ${CLAUDE_PLUGIN_ROOT} literally
/**
 * Plugins and marketplaces in the mock engine (round 5: `plugins.list`, `plugins.preview`,
 * `plugins.install`, `plugins.update`, `plugins.remove`, `plugins.setEnabled`, `plugins.approve`
 * and the four marketplace methods), answered as the real engine answers them
 * (packages/engine/src/plugins), from a small store kept in memory.
 *
 * The setup it pretends to read:
 * - dawg's `formatter@acme`, installed for every project, on, its code approved: one command and
 *   a hook that runs a script after edits. Updating it once moves 1.2.0 to 1.3.0.
 * - Claude Code's `reviewer@team-tools`, read in place, whose agent grants tools and waits for
 *   one approval in dawg.
 * - dawg's marketplace `acme`, listing formatter, linter, `deploy` on npm, and one in an archive
 *   dawg cannot fetch; Claude Code's `team-tools`.
 * - Round 9 (`plugins.config`, `plugins.configure`): `deploy` asks for values (a region among two,
 *   a sensitive token, an optional switch), adds a `deploy-cli` command to the PATH, needs
 *   `formatter@acme`, and stays off once installed, so turning it on asks for its values first.
 *   A sensitive value is kept as "set" only, never sent back, as the engine does.
 * - `~/code/tally`'s `.claude/settings.json` asks for `linter@acme`, which is offered.
 *
 * Any folder, git URL or owner/repo previews as a plugin named after its last part, with one
 * command and one hook. No Node APIs (the mock runs in a browser tab too).
 */
import type {
  MarketplaceEntry,
  MarketplaceInfo,
  MethodParams,
  MethodResult,
  PluginComponent,
  PluginConfig,
  PluginConfigOption,
  PluginConfigValue,
  PluginInfo,
  PluginOffer,
  PluginPreview,
  PluginScope,
} from "@dawg/protocol";
import { ErrorCodes, RpcError } from "@dawg/protocol";

const TIME = "2026-12-04T10:00:00.000Z";

interface Installed {
  info: PluginInfo;
  /** The project a project or personal install belongs to; null for every project. */
  projectDir: string | null;
}

interface Market {
  info: MarketplaceInfo;
  entries: Omit<MarketplaceEntry, "installed">[];
}

function hookOf(command: string): PluginComponent {
  return {
    kind: "hook",
    name: "PostToolUse (Write|Edit)",
    detail: command,
    status: "loaded",
    notes: [],
    code: true,
  };
}

/** Round 9: a plugin's bin/ folder, as the engine lists it. */
function binOf(commands: readonly string[]): PluginComponent {
  return {
    kind: "other",
    name: "Commands in bin/",
    detail: commands.join(", "),
    status: "loaded",
    notes: [],
    code: true,
  };
}

function commandOf(plugin: string, name: string, description: string): PluginComponent {
  return {
    kind: "command",
    name: `/${plugin}:${name}`,
    detail: description,
    status: "loaded",
    notes: [],
    code: false,
  };
}

/** Round 9: what `deploy` asks for, unset. */
function deployOptions(): PluginConfigOption[] {
  const base = {
    required: true,
    sensitive: false,
    multiple: false,
    choices: null,
    min: null,
    max: null,
    default: null,
    set: false,
    value: null,
  };
  return [
    {
      ...base,
      key: "region",
      type: "string",
      title: "Region",
      description: "Where it deploys",
      choices: ["eu", "us"],
    },
    {
      ...base,
      key: "token",
      type: "string",
      title: "API token",
      description: "The key for the deploy service",
      sensitive: true,
    },
    {
      ...base,
      key: "verbose",
      type: "boolean",
      title: "Verbose",
      description: "Print each step",
      required: false,
      default: false,
    },
  ];
}

/** "acme/plugins" and "https://example.com/acme/tools.git" → "plugins", "tools". */
function lastPart(text: string): string {
  const parts = text
    .replace(/[#@].*$/, "")
    .replace(/\/+$/, "")
    .split(/[/:]/);
  return (parts.at(-1) ?? text).replace(/\.git$/, "").toLowerCase();
}

export class MockPlugins {
  readonly #homeDir: string;
  readonly #installed = new Map<string, Installed>();
  readonly #markets = new Map<string, Market>();
  readonly #previews = new Map<string, PluginPreview>();
  /** Plugins updated once: the next update finds them at the latest. */
  readonly #updated = new Set<string>();
  /** Round 9: the values saved per plugin; a sensitive one is kept as `true`, its text dropped. */
  readonly #values = new Map<string, Record<string, PluginConfigValue | true>>();
  #nextPreview = 1;

  constructor(homeDir: string) {
    this.#homeDir = homeDir;
    const home = homeDir;
    this.#installed.set("formatter@acme", {
      projectDir: null,
      info: {
        id: "formatter@acme",
        name: "formatter",
        marketplace: "acme",
        version: "1.2.0",
        description: "Formats code after each edit",
        installedBy: "dawg",
        scope: "user",
        installPath: `${home}/.dawg/plugins/cache/acme/formatter/1.2.0`,
        source: "acme (github: acme/plugins)",
        enabled: true,
        enabledIn: `${home}/.dawg/settings.json`,
        consent: "approved",
        codeHash: "sha256:f0a1",
        status: "loaded",
        notes: [],
        components: [
          commandOf("formatter", "fmt", "Format the files you name"),
          hookOf("${CLAUDE_PLUGIN_ROOT}/scripts/format.sh"),
        ],
        installedAt: TIME,
        lastUpdated: TIME,
      },
    });
    this.#installed.set("reviewer@team-tools", {
      projectDir: null,
      info: {
        id: "reviewer@team-tools",
        name: "reviewer",
        marketplace: "team-tools",
        version: "0.4.1",
        description: "A code reviewer agent and its checklist",
        installedBy: "claude",
        scope: "user",
        installPath: `${home}/.claude/plugins/cache/team-tools/reviewer/0.4.1`,
        source: "team-tools (github: team/tools)",
        enabled: true,
        enabledIn: `${home}/.claude/settings.json`,
        consent: "needs-approval",
        codeHash: "sha256:9b2c",
        status: "needs-approval",
        notes: [
          "Installed with Claude Code: its code runs in dawg once you approve it.",
          "Its LSP server is not supported yet.",
        ],
        components: [
          commandOf("reviewer", "checklist", "Print the review checklist"),
          {
            kind: "agent",
            name: "reviewer:code-reviewer",
            detail: "Reviews changes for bugs and missing tests",
            status: "needs-approval",
            notes: ["Grants Bash(npm test *) while it works."],
            code: true,
          },
          {
            kind: "other",
            name: "LSP server: typescript",
            detail: "typescript-language-server --stdio",
            status: "not-supported",
            notes: ["LSP servers are not supported yet."],
            code: false,
          },
        ],
        installedAt: TIME,
        lastUpdated: TIME,
      },
    });
    this.#markets.set("acme", {
      info: {
        name: "acme",
        source: "github: acme/plugins",
        addedBy: "dawg",
        installLocation: `${home}/.dawg/plugins/marketplaces/acme`,
        lastUpdated: TIME,
        pluginCount: 4,
        problems: [],
      },
      entries: [
        {
          name: "formatter",
          id: "formatter@acme",
          description: "Formats code after each edit",
          version: "1.2.0",
          category: "productivity",
          source: "./plugins/formatter",
          fetchable: true,
          reason: null,
        },
        {
          name: "linter",
          id: "linter@acme",
          description: "Lints the files an edit touched",
          version: "2.0.0",
          category: "quality",
          source: "./plugins/linter",
          fetchable: true,
          reason: null,
        },
        {
          name: "deploy",
          id: "deploy@acme",
          description: "Deploys from a session",
          version: "0.3.0",
          category: null,
          source: "npm: @acme/deploy-plugin",
          fetchable: true,
          reason: null,
        },
        {
          name: "bundle",
          id: "bundle@acme",
          description: "Kept in a zip archive",
          version: null,
          category: null,
          source: "archive: https://example.com/bundle.zip",
          fetchable: false,
          reason: "dawg does not install plugins from archives yet.",
        },
      ],
    });
    this.#markets.set("team-tools", {
      info: {
        name: "team-tools",
        source: "github: team/tools",
        addedBy: "claude",
        installLocation: `${home}/.claude/plugins/marketplaces/team-tools`,
        lastUpdated: TIME,
        pluginCount: 1,
        problems: [],
      },
      entries: [
        {
          name: "reviewer",
          id: "reviewer@team-tools",
          description: "A code reviewer agent and its checklist",
          version: "0.4.1",
          category: null,
          source: "./reviewer",
          fetchable: true,
          reason: null,
        },
      ],
    });
  }

  #applies(entry: Installed, projectDir: string | null): boolean {
    return entry.projectDir === null || entry.projectDir === projectDir;
  }

  #offers(projectDir: string | null): PluginOffer[] {
    if (projectDir !== `${this.#homeDir}/code/tally` || this.#installed.has("linter@acme")) {
      return [];
    }
    return [
      {
        kind: "plugin",
        name: "linter@acme",
        source: null,
        declaredIn: `${projectDir}/.claude/settings.json`,
      },
    ];
  }

  #find(id: string, projectDir: string | null): Installed {
    const entry = this.#installed.get(id);
    if (entry === undefined || !this.#applies(entry, projectDir)) {
      throw new RpcError(ErrorCodes.InvalidParams, `No plugin ${id} is installed here.`);
    }
    return entry;
  }

  #settingsPath(scope: PluginScope, projectDir: string | null): string {
    if (scope === "user") return `${this.#homeDir}/.dawg/settings.json`;
    if (projectDir === null) {
      throw new RpcError(ErrorCodes.InvalidParams, `The ${scope} scope needs a project.`);
    }
    return `${projectDir}/.dawg/${scope === "local" ? "settings.local.json" : "settings.json"}`;
  }

  /** `/plugin` for clients without Settings: the plugins that apply here, as Markdown. */
  text(projectDir: string | null): string {
    const plugins = this.list(projectDir).plugins;
    if (plugins.length === 0) return "No plugins apply here. Install one in Settings → Plugins.";
    return [
      "Plugins for this project:",
      "",
      ...plugins.map(
        (p) =>
          `- **${p.id}**${p.version === null ? "" : ` ${p.version}`}: ${p.enabled ? "on" : "off"}${p.consent === "needs-approval" ? ", its code waits for your approval" : ""}.`,
      ),
    ].join("\n");
  }

  list(projectDir: string | null): MethodResult<"plugins.list"> {
    return {
      projectDir,
      plugins: [...this.#installed.values()]
        .filter((entry) => this.#applies(entry, projectDir))
        .map((entry) => entry.info)
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
      marketplaces: [...this.#markets.values()].map((market) => market.info),
      offers: this.#offers(projectDir),
      storeDir: `${this.#homeDir}/.dawg/plugins`,
    };
  }

  preview(params: MethodParams<"plugins.preview">): PluginPreview {
    // An entry picked from a list comes named exactly, never as text to read (as the engine does).
    const picked = params.entry;
    const source =
      picked === undefined ? params.source.trim() : `${picked.name}@${picked.marketplace}`;
    const typed = /^([a-z0-9][a-z0-9._-]*)@([a-z0-9][a-z0-9._-]*)$/i.exec(source);
    const at =
      picked !== undefined
        ? { name: picked.name, market: picked.marketplace }
        : typed === null
          ? null
          : { name: typed[1] as string, market: typed[2] as string };
    let name: string;
    let marketplace = "direct";
    let version: string | null = "1.0.0";
    let description: string | null = null;
    let from = source;
    if (at !== null) {
      const market = this.#markets.get(at.market);
      const entry = market?.entries.find((e) => e.name === at.name);
      if (market === undefined || entry === undefined) {
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `No marketplace dawg knows lists ${source}. Add the marketplace first.`,
        );
      }
      if (!entry.fetchable) throw new RpcError(ErrorCodes.InvalidParams, entry.reason ?? "");
      name = entry.name;
      marketplace = market.info.name;
      version = entry.version;
      description = entry.description;
      from = `${market.info.name} (${market.info.source})`;
    } else if (/^(\.{0,2}\/|~\/|https?:\/\/|git@|[\w.-]+\/[\w.-]+(#.*)?$)/.test(source)) {
      name = lastPart(source);
    } else {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        `“${source}” is not a folder, a git URL, owner/repo or name@marketplace.`,
      );
    }
    const id = `${name}@${marketplace}`;
    const previewId = `preview-${this.#nextPreview++}`;
    const preview: PluginPreview = {
      previewId,
      id,
      name,
      marketplace,
      version,
      description,
      source: from,
      status: "loaded",
      notes: [],
      components: [
        commandOf(name, "run", `Runs ${name}`),
        hookOf("${CLAUDE_PLUGIN_ROOT}/scripts/check.sh"),
      ],
      codeHash: `sha256:${previewId}`,
      installedIn: [...this.#installed.values()]
        .filter((entry) => entry.info.id === id)
        .map((entry) => entry.info.scope),
      defaultEnabled: true,
    };
    // Round 9: deploy asks for values, adds a command and needs formatter.
    if (id === "deploy@acme") {
      preview.defaultEnabled = false;
      preview.config = { options: 3, missing: ["Region", "API token"] };
      preview.commands = ["deploy-cli"];
      preview.dependencies = [this.#dependency()];
      preview.components = [...preview.components, binOf(["deploy-cli"])];
    }
    this.#previews.set(previewId, preview);
    return preview;
  }

  install(params: MethodParams<"plugins.install">): MethodResult<"plugins.install"> {
    const preview = this.#previews.get(params.previewId);
    if (preview === undefined) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        "That preview is no longer kept. Preview the plugin again.",
      );
    }
    const scope = params.scope ?? "user";
    const settingsPath = this.#settingsPath(scope, params.projectDir);
    this.#previews.delete(params.previewId);
    const info: PluginInfo = {
      id: preview.id,
      name: preview.name,
      marketplace: preview.marketplace,
      version: preview.version,
      description: preview.description,
      installedBy: "dawg",
      scope,
      installPath: `${this.#homeDir}/.dawg/plugins/cache/${preview.marketplace}/${preview.name}/${preview.version ?? "unknown"}`,
      source: preview.source,
      enabled: preview.defaultEnabled,
      enabledIn: preview.defaultEnabled ? settingsPath : null,
      consent: preview.codeHash === null ? "not-needed" : "approved",
      codeHash: preview.codeHash,
      status: preview.status,
      notes: preview.notes,
      components: preview.components,
      installedAt: TIME,
      lastUpdated: TIME,
      ...(preview.config === undefined ? {} : { config: preview.config }),
      ...(preview.commands === undefined ? {} : { commands: preview.commands }),
      ...(preview.dependencies === undefined ? {} : { dependencies: preview.dependencies }),
    };
    this.#installed.set(info.id, {
      info,
      projectDir: scope === "user" ? null : params.projectDir,
    });
    return { plugin: info, settingsPath: preview.defaultEnabled ? settingsPath : null };
  }

  update(params: MethodParams<"plugins.update">): MethodResult<"plugins.update"> {
    const entry = this.#find(params.id, params.projectDir);
    const info = entry.info;
    if (info.installedBy === "claude") {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${info.id} was installed with Claude Code, which dawg never changes. Update it with Claude Code.`,
      );
    }
    if (this.#updated.has(info.id) || info.version === null) {
      return { plugin: info, from: info.version, to: info.version, changed: false };
    }
    this.#updated.add(info.id);
    const [major = "0", minor = "0"] = info.version.split(".");
    const next = `${major}.${Number(minor) + 1}.0`;
    entry.info = {
      ...info,
      version: next,
      installPath: info.installPath.replace(/[^/]+$/, next),
      lastUpdated: TIME,
    };
    return { plugin: entry.info, from: info.version, to: next, changed: true };
  }

  remove(params: MethodParams<"plugins.remove">): MethodResult<"plugins.remove"> {
    const entry = this.#find(params.id, params.projectDir);
    if (entry.info.installedBy === "claude") {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${entry.info.id} was installed with Claude Code, which dawg never changes. Turn it off here, or remove it with Claude Code.`,
      );
    }
    this.#installed.delete(params.id);
    return { scope: entry.info.scope };
  }

  /** Round 9: formatter@acme as deploy needs it. */
  #dependency() {
    const formatter = this.#installed.get("formatter@acme")?.info;
    return {
      id: "formatter@acme",
      version: null,
      installed: formatter !== undefined,
      enabled: formatter?.enabled === true,
      satisfied: formatter?.enabled === true,
    };
  }

  /** Round 9: `plugins.config`, the values a plugin asks for and which are set. */
  config(params: MethodParams<"plugins.config">): MethodResult<"plugins.config"> {
    return { config: this.#config(this.#find(params.id, params.projectDir).info) };
  }

  #config(info: PluginInfo): PluginConfig {
    if (info.id !== "deploy@acme") return { id: info.id, name: info.name, groups: [] };
    const saved = this.#values.get(info.id) ?? {};
    const options = deployOptions().map((option) => {
      const value = saved[option.key];
      return {
        ...option,
        set: value !== undefined,
        value: value === undefined || value === true || option.sensitive ? null : value,
      };
    });
    const missing = options
      .filter((o) => o.required && !o.set && o.default === null)
      .map((o) => o.key);
    return {
      id: info.id,
      name: info.name,
      groups: [{ server: null, title: info.name, options, missing }],
    };
  }

  /** Round 9: `plugins.configure`, checked as the engine checks values. */
  configure(params: MethodParams<"plugins.configure">): MethodResult<"plugins.configure"> {
    const entry = this.#find(params.id, params.projectDir);
    if (entry.info.id !== "deploy@acme" || params.server !== undefined) {
      throw new RpcError(ErrorCodes.InvalidParams, `${params.id} asks for no values.`);
    }
    const options = deployOptions();
    const saved = { ...(this.#values.get(params.id) ?? {}) };
    for (const [key, value] of Object.entries(params.values)) {
      const option = options.find((o) => o.key === key);
      if (option === undefined) {
        throw new RpcError(ErrorCodes.InvalidParams, `It asks for no value named ${key}.`);
      }
      if (option.choices !== null && !option.choices.includes(String(value))) {
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `${option.title} should be one of: ${option.choices.join(", ")}.`,
        );
      }
      if (option.required && String(value).trim() === "") {
        throw new RpcError(ErrorCodes.InvalidParams, `${option.title} is required.`);
      }
      saved[key] = option.sensitive ? true : value;
    }
    for (const key of params.clear ?? []) delete saved[key];
    this.#values.set(params.id, saved);
    const config = this.#config(entry.info);
    const missing = config.groups[0]?.options
      .filter((o) => o.required && !o.set && o.default === null)
      .map((o) => o.title);
    entry.info = {
      ...entry.info,
      config: { options: 3, missing: missing ?? [] },
    };
    return { config };
  }

  setEnabled(params: MethodParams<"plugins.setEnabled">): MethodResult<"plugins.setEnabled"> {
    const entry = this.#find(params.id, params.projectDir);
    const path = this.#settingsPath(params.scope ?? entry.info.scope, params.projectDir);
    entry.info = { ...entry.info, enabled: params.enabled, enabledIn: path };
    return { path, plugin: entry.info };
  }

  approve(params: MethodParams<"plugins.approve">): MethodResult<"plugins.approve"> {
    const entry = this.#find(params.id, params.projectDir);
    if (entry.info.codeHash !== params.hash) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${params.id}'s code changed since it was shown. Review it again.`,
      );
    }
    entry.info = {
      ...entry.info,
      consent: "approved",
      status: entry.info.status === "needs-approval" ? "partly-supported" : entry.info.status,
      components: entry.info.components.map((c) =>
        c.status === "needs-approval" ? { ...c, status: "loaded" } : c,
      ),
    };
    return { plugin: entry.info };
  }

  marketplaceAdd(
    params: MethodParams<"plugins.marketplaceAdd">,
  ): MethodResult<"plugins.marketplaceAdd"> {
    const name = lastPart(params.source);
    if (name === "") {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        "Invalid marketplace source. Try owner/repo, https://…, or ./path.",
      );
    }
    if (this.#markets.has(name)) {
      throw new RpcError(ErrorCodes.InvalidState, `A marketplace named ${name} is known already.`);
    }
    const market: Market = {
      info: {
        name,
        source: params.source,
        addedBy: "dawg",
        installLocation: `${this.#homeDir}/.dawg/plugins/marketplaces/${name}`,
        lastUpdated: TIME,
        pluginCount: 1,
        problems: [],
      },
      entries: [
        {
          name: "starter",
          id: `starter@${name}`,
          description: "A first plugin from this marketplace",
          version: "0.1.0",
          category: null,
          source: "./plugins/starter",
          fetchable: true,
          reason: null,
        },
      ],
    };
    this.#markets.set(name, market);
    return { marketplace: market.info };
  }

  marketplaceUpdate(
    params: MethodParams<"plugins.marketplaceUpdate">,
  ): MethodResult<"plugins.marketplaceUpdate"> {
    if (params.name !== null) {
      const market = this.#markets.get(params.name);
      if (market === undefined) {
        throw new RpcError(ErrorCodes.InvalidParams, `No marketplace is named ${params.name}.`);
      }
      if (market.info.addedBy === "claude") {
        throw new RpcError(
          ErrorCodes.InvalidState,
          `${params.name} was added with Claude Code, whose copy dawg never changes.`,
        );
      }
      return { updated: [market.info] };
    }
    return {
      updated: [...this.#markets.values()]
        .filter((market) => market.info.addedBy === "dawg")
        .map((market) => market.info),
    };
  }

  marketplaceRemove(
    params: MethodParams<"plugins.marketplaceRemove">,
  ): MethodResult<"plugins.marketplaceRemove"> {
    const market = this.#markets.get(params.name);
    if (market === undefined) {
      throw new RpcError(ErrorCodes.InvalidParams, `No marketplace is named ${params.name}.`);
    }
    if (market.info.addedBy === "claude") {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${params.name} was added with Claude Code, whose files dawg never changes.`,
      );
    }
    this.#markets.delete(params.name);
    const removedPlugins: string[] = [];
    for (const [id, entry] of this.#installed) {
      if (entry.info.marketplace === params.name && entry.info.installedBy === "dawg") {
        this.#installed.delete(id);
        removedPlugins.push(id);
      }
    }
    return { removedPlugins };
  }

  marketplaceBrowse(
    params: MethodParams<"plugins.marketplaceBrowse">,
  ): MethodResult<"plugins.marketplaceBrowse"> {
    const market = this.#markets.get(params.name);
    if (market === undefined) {
      throw new RpcError(ErrorCodes.InvalidParams, `No marketplace is named ${params.name}.`);
    }
    return {
      marketplace: market.info,
      entries: market.entries.map((entry) => {
        const installed = this.#installed.get(entry.id);
        return {
          ...entry,
          installed: installed !== undefined && this.#applies(installed, params.projectDir),
        };
      }),
    };
  }
}
