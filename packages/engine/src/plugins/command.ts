/**
 * `/plugin`, mirroring Claude Code's documented session forms: list the plugins (`/plugin`,
 * `/plugin list [--enabled|--disabled]`), install one (`/plugin install <source>` shows what it
 * holds; `/plugin confirm <code>` installs exactly that), enable, disable, update, uninstall and
 * approve one, and manage marketplaces (`/plugin marketplace add|list|update|remove|browse`).
 * Round 9: `/plugin configure <plugin>` (alias `config`) lists the values a plugin asks for and
 * sets those that are not sensitive; a sensitive one is never typed into a session, whose
 * transcript would keep it. `/reload-plugins` (./reload-command.ts) applies changes to the
 * session it is typed in. The app opens Settings → Plugins for `/plugin` instead.
 */
import type {
  MarketplaceInfo,
  PluginComponent,
  PluginInfo,
  PluginPreview,
  PluginScope,
} from "@dawg/protocol";
import { CommandError, type SlashCommand } from "../commands/types.ts";
import { RuntimeError } from "../runtime/errors.ts";
import type { PluginManager } from "./manager.ts";

const KIND_WORDS: Record<PluginComponent["kind"], string> = {
  command: "Command",
  skill: "Skill",
  agent: "Agent",
  hook: "Hook",
  "mcp-server": "MCP server",
  other: "Not run",
};

/** One part, as a Markdown list item. */
export function componentLine(part: PluginComponent): string {
  const detail = part.detail === "" ? "" : `: ${part.detail}`;
  const code = part.code ? " (runs code)" : "";
  const status = part.status === "loaded" ? "" : ` [${part.status}]`;
  const notes = part.notes.length === 0 ? "" : ` ${part.notes.join(" ")}`;
  return `- ${KIND_WORDS[part.kind]} **${part.name}**${code}${detail}${status}${notes}`;
}

/** What a plugin holds and what installing it means, as Markdown. */
export function previewText(preview: PluginPreview): string[] {
  const lines = [
    `**${preview.id}**${preview.version === null ? "" : ` ${preview.version}`}, from ${preview.source}`,
  ];
  if (preview.description !== null) lines.push(preview.description);
  lines.push("");
  if (preview.components.length === 0) lines.push("It holds nothing dawg can use.");
  else lines.push(...preview.components.map(componentLine));
  if (preview.notes.length > 0) lines.push("", ...preview.notes.map((note) => `- ${note}`));
  if (preview.installedIn.length > 0) {
    lines.push(
      "",
      `Installed already in: ${preview.installedIn.join(", ")}. Installing again replaces that copy.`,
    );
  }
  if (preview.codeHash !== null) {
    lines.push(
      "",
      "It runs code on this Mac: the parts marked “runs code” above, and the plugin's own files they may run (its scripts). Installing it approves exactly those parts and every file in the plugin; an update that changes any of them asks again.",
    );
  }
  if (!preview.defaultEnabled)
    lines.push("", "Its manifest says to leave it off after installing.");
  // Round 9: what else installing it means.
  if (preview.commands !== undefined && preview.commands.length > 0) {
    lines.push(
      "",
      `It adds these commands to the PATH of the Bash tool's commands, after your own folders: ${preview.commands.join(", ")}.`,
    );
  }
  if (preview.config !== undefined) {
    lines.push(
      "",
      `It asks for ${preview.config.options === 1 ? "1 value" : `${preview.config.options} values`}${preview.config.missing.length === 0 ? "" : `; it does not run until these are set: ${preview.config.missing.join(", ")}`}.`,
    );
  }
  for (const dep of preview.dependencies ?? []) {
    if (dep.satisfied) continue;
    lines.push(
      "",
      `It needs ${dep.id}${dep.version === null ? "" : ` (${dep.version})`}, which ${dep.installed ? (dep.enabled ? "is of another version" : "is off") : "is not installed"}.${dep.installable === true ? ` Install it after this one: /plugin install ${dep.id}` : ""}`,
    );
  }
  return lines;
}

/** One installed plugin, as a Markdown list item. */
export function pluginLine(plugin: PluginInfo): string {
  const state = plugin.enabled ? "on" : "off";
  const consent = plugin.consent === "needs-approval" ? ", waits for your approval" : "";
  const by = plugin.installedBy === "claude" ? ", installed with Claude Code" : "";
  const version = plugin.version === null ? "" : ` ${plugin.version}`;
  // Round 9: why one that is on does not run.
  const waiting =
    plugin.waiting === undefined || plugin.waiting.length === 0
      ? ""
      : `. Waiting: ${plugin.waiting.join(" ")}`;
  return `- **${plugin.id}**${version} (${plugin.scope}${by}): ${state}${consent}${plugin.description === null ? "" : `. ${plugin.description}`}${waiting}`;
}

export function marketplaceLine(marketplace: MarketplaceInfo): string {
  const count =
    marketplace.pluginCount === null
      ? ""
      : `, ${marketplace.pluginCount === 1 ? "1 plugin" : `${marketplace.pluginCount} plugins`}`;
  const by = marketplace.addedBy === "claude" ? ", Claude Code's" : "";
  const problems = marketplace.problems.length === 0 ? "" : ` ${marketplace.problems.join(" ")}`;
  return `- **${marketplace.name}** (${marketplace.source}${by}${count})${problems}`;
}

/** Codes `/plugin confirm` takes, to the previews they stand for. */
const pending = new Map<string, string>();

function codeOf(previewId: string): string {
  return previewId.replace(/-/g, "").slice(0, 8);
}

/** Takes `--scope <s>` (or `-s <s>`) and the flags out of a command's words. */
function options(words: readonly string[]): {
  rest: string[];
  scope: PluginScope | undefined;
  flags: Set<string>;
} {
  const rest: string[] = [];
  const flags = new Set<string>();
  let scope: PluginScope | undefined;
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    if (word === "--scope" || word === "-s") {
      const value = words[i + 1];
      i++;
      if (value !== "user" && value !== "project" && value !== "local") {
        throw new CommandError("plugin", "--scope takes user, project or local.");
      }
      scope = value;
    } else if (word.startsWith("--scope=")) {
      const value = word.slice("--scope=".length);
      if (value !== "user" && value !== "project" && value !== "local") {
        throw new CommandError("plugin", "--scope takes user, project or local.");
      }
      scope = value;
    } else if (word.startsWith("-")) flags.add(word);
    else rest.push(word);
  }
  return { rest, scope, flags };
}

const USAGE =
  "Use /plugin, /plugin install <source>, /plugin confirm <code>, /plugin enable|disable|update|uninstall|approve|configure <plugin>, or /plugin marketplace add|list|update|remove|browse.";

/** Round 9: where a sensitive value, or any value a session cannot take, is set. */
export function configureHint(id: string): string {
  return `Set them in Settings → Plugins, with \`dawg plugin configure ${id}\`, or here with \`/plugin configure ${id} <key>=<value>\` (not for sensitive values).`;
}

/** Round 9: `/plugin configure <plugin> [key=value …]`. */
async function configure(
  manager: PluginManager,
  projectDir: string | null,
  id: string,
  pairs: readonly string[],
): Promise<string> {
  const config = await manager.config(projectDir, id);
  if (config.groups.length === 0) return `${id} asks for no values.`;
  if (pairs.length === 0) {
    const lines = [`Values ${id} asks for:`];
    for (const group of config.groups) {
      if (group.server !== null) lines.push("", `${group.title}:`);
      for (const option of group.options) {
        const tags = [
          option.required ? "required" : "optional",
          ...(option.sensitive ? ["sensitive"] : []),
          option.set ? "set" : "not set",
        ];
        const key = group.server === null ? option.key : `${group.server}.${option.key}`;
        lines.push(`- \`${key}\` ${option.title} (${tags.join(", ")}): ${option.description}`);
      }
    }
    lines.push("", configureHint(id));
    return lines.join("\n");
  }
  // Grouped by server: "key=value" for the plugin's own, "server.key=value" for a bundle's.
  const changes = new Map<string | undefined, Record<string, string>>();
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new CommandError("plugin", `Write each value as key=value: ${pair}`);
    const name = pair.slice(0, eq);
    const dot = name.indexOf(".");
    const server = dot > 0 ? name.slice(0, dot) : undefined;
    const key = dot > 0 ? name.slice(dot + 1) : name;
    const group = config.groups.find((g) => (g.server ?? undefined) === server);
    const option = group?.options.find((o) => o.key === key);
    if (option === undefined)
      throw new CommandError("plugin", `${id} asks for no value named ${name}.`);
    if (option.sensitive) {
      throw new CommandError(
        "plugin",
        `${name} is sensitive, so it is not typed into a session, whose transcript would keep it. Set it in Settings → Plugins or with \`dawg plugin configure ${id}\`.`,
      );
    }
    const values = changes.get(server) ?? {};
    values[key] = pair.slice(eq + 1);
    changes.set(server, values);
  }
  for (const [server, values] of changes) {
    await manager.configure(projectDir, id, {
      ...(server === undefined ? {} : { server }),
      values,
    });
  }
  return `Saved ${pairs.length === 1 ? "1 value" : `${pairs.length} values`} for ${id}. Run /reload-plugins to use ${pairs.length === 1 ? "it" : "them"} in this session.`;
}

export const pluginCommand: SlashCommand = {
  name: "plugin",
  description: "Show plugins, install one, turn one on or off, or manage marketplaces",
  argumentHint:
    "[list | install <source> | enable <plugin> | disable <plugin> | update <plugin> | uninstall <plugin> | marketplace …]",
  async run(ctx) {
    const manager = ctx.engine.plugins;
    const projectDir = ctx.session.projectDir;
    const words = ctx.args.split(/\s+/).filter(Boolean);
    const verb = (words[0] ?? "list").toLowerCase();
    const { rest, scope, flags } = options(words.slice(1));
    const target = rest[0] ?? "";
    const need = (what: string) => {
      if (target === "")
        throw new CommandError("plugin", `Name the ${what}: /plugin ${verb} <${what}>`);
    };
    try {
      switch (verb) {
        case "list":
        case "manage": {
          const listed = await manager.list(projectDir);
          let plugins = listed.plugins;
          if (flags.has("--enabled")) plugins = plugins.filter((p) => p.enabled);
          if (flags.has("--disabled")) plugins = plugins.filter((p) => !p.enabled);
          const lines =
            plugins.length === 0
              ? ["No plugins installed. Use /plugin install <source> to install one."]
              : ["Installed plugins:", "", ...plugins.map(pluginLine)];
          if (listed.offers.length > 0) {
            lines.push("", "Asked for by settings, not installed or added:");
            for (const offer of listed.offers) {
              lines.push(
                offer.kind === "plugin"
                  ? `- Plugin **${offer.name}**: /plugin install ${offer.name}`
                  : // Round 9 review: which file asks for it, so the person knows whose it is.
                    `- Marketplace **${offer.name}** (from ${offer.declaredIn})${offer.source === null ? "" : `: /plugin marketplace add ${offer.source}`}`,
              );
            }
          }
          const waiting = plugins.filter((p) => p.consent === "needs-approval");
          if (waiting.length > 0) {
            lines.push(
              "",
              `To approve one's code, run ${waiting.map((p) => `\`/plugin approve ${p.id}\``).join(" or ")}.`,
            );
          }
          return { kind: "output", text: lines.join("\n") };
        }
        case "install":
        case "i": {
          need("source");
          const preview = await manager.preview(projectDir, rest.join(" "));
          const code = codeOf(preview.previewId);
          pending.set(code, preview.previewId);
          const where = scope === undefined ? "" : ` --scope ${scope}`;
          const lines = previewText(preview);
          lines.push(
            "",
            preview.status === "invalid"
              ? "It cannot be installed."
              : `To install it, run \`/plugin confirm ${code}${where}\`. Sessions opened afterwards have it, and /reload-plugins brings it into this one.`,
          );
          return { kind: "output", text: lines.join("\n") };
        }
        case "confirm": {
          need("code");
          const previewId = pending.get(target);
          if (previewId === undefined) {
            throw new CommandError(
              "plugin",
              "That code is not a preview this session made. Run /plugin install <source> again.",
            );
          }
          const result = await manager.install(projectDir, previewId, scope ?? "user");
          pending.delete(target);
          // Round 9: what it still waits for.
          const after: string[] = [];
          const missing = result.plugin.config?.missing ?? [];
          if (missing.length > 0) {
            after.push(
              `It does not run until these values are set: ${missing.join(", ")}. ${configureHint(result.plugin.id)}`,
            );
          }
          for (const dep of result.plugin.dependencies ?? []) {
            if (!dep.installed) after.push(`It needs ${dep.id}: /plugin install ${dep.id}`);
          }
          return {
            kind: "output",
            text: [
              `Installed ${result.plugin.id} (scope: ${result.plugin.scope}). ${result.settingsPath === null ? "It is off until you turn it on." : `Turned on in ${result.settingsPath}.`} Sessions opened from now on have it; /reload-plugins brings it into this one.`,
              ...after,
            ].join("\n\n"),
          };
        }
        case "enable":
        case "disable": {
          need("plugin");
          const id = await resolveId(manager, projectDir, target);
          // Round 9: a session cannot ask for values (a sensitive one would stay in its
          // transcript), so one that still needs some is refused, with where to set them.
          if (verb === "enable") {
            const listed = await manager.list(projectDir);
            const missing = listed.plugins.find((p) => p.id === id)?.config?.missing ?? [];
            if (missing.length > 0) {
              throw new CommandError(
                "plugin",
                `${id} needs values before it can be turned on: ${missing.join(", ")}. ${configureHint(id)}`,
              );
            }
          }
          const result = await manager.setEnabled(projectDir, id, verb === "enable", scope);
          return {
            kind: "output",
            text: `${id} is ${verb === "enable" ? "on" : "off"} (written to ${result.path}). Sessions opened from now on see the change; /reload-plugins applies it to this one.`,
          };
        }
        case "configure":
        case "config": {
          need("plugin");
          const id = await resolveId(manager, projectDir, target);
          return { kind: "output", text: await configure(manager, projectDir, id, rest.slice(1)) };
        }
        case "update": {
          need("plugin");
          const id = await resolveId(manager, projectDir, target);
          const result = await manager.update(projectDir, id, scope);
          if (!result.changed) {
            return {
              kind: "output",
              text: `${id} is already at the latest version (${result.to ?? "unknown"}).`,
            };
          }
          const waits = result.plugin.consent === "needs-approval";
          return {
            kind: "output",
            text: `Updated ${id} from ${result.from ?? "unknown"} to ${result.to ?? "unknown"}.${waits ? ` Its code changed, so it waits for your approval: /plugin approve ${id}.` : ""}`,
          };
        }
        case "uninstall":
        case "remove":
        case "rm": {
          need("plugin");
          const id = await resolveId(manager, projectDir, target);
          const result = await manager.remove(projectDir, id, scope, flags.has("--keep-data"));
          return { kind: "output", text: `Uninstalled ${id} (scope: ${result.scope}).` };
        }
        case "approve": {
          need("plugin");
          const id = await resolveId(manager, projectDir, target);
          const listed = await manager.list(projectDir);
          const plugin = listed.plugins.find((p) => p.id === id);
          if (plugin === undefined)
            throw new CommandError("plugin", `${id} is not installed here.`);
          if (plugin.codeHash === null || plugin.consent !== "needs-approval") {
            return { kind: "output", text: `${id} has nothing waiting for approval.` };
          }
          const code = plugin.codeHash.replace(/^sha256:/, "").slice(0, 8);
          if (rest[1] === undefined) {
            const parts = plugin.components.filter((part) => part.code).map(componentLine);
            return {
              kind: "output",
              text: [
                `${id} runs this code, and may run any file in the plugin:`,
                "",
                ...parts,
                "",
                `Approving covers these parts and every file in the plugin as it is now. To approve it, run \`/plugin approve ${id} ${code}\`.`,
              ].join("\n"),
            };
          }
          if (rest[1] !== code) {
            throw new CommandError(
              "plugin",
              `That code does not match ${id}'s code now. Run /plugin approve ${id} to see it again.`,
            );
          }
          await manager.approve(projectDir, id, plugin.codeHash);
          return {
            kind: "output",
            text: `Approved ${id}'s code. Sessions opened from now on run it.`,
          };
        }
        case "marketplace":
        case "marketplaces":
          return { kind: "output", text: await marketplaceCommand(manager, projectDir, rest) };
        default:
          throw new CommandError("plugin", `Unknown /plugin ${verb}. ${USAGE}`);
      }
    } catch (error) {
      if (error instanceof RuntimeError) throw new CommandError("plugin", error.message);
      throw error;
    }
  },
};

/** A plugin as typed: "name@marketplace", or a name only one installed plugin has. */
async function resolveId(
  manager: PluginManager,
  projectDir: string | null,
  typed: string,
): Promise<string> {
  if (typed.includes("@")) return typed;
  const listed = await manager.list(projectDir);
  const matches = listed.plugins.filter((p) => p.name === typed || p.id.startsWith(`${typed}@`));
  if (matches.length === 1) return (matches[0] as PluginInfo).id;
  if (matches.length > 1) {
    throw new CommandError(
      "plugin",
      `${matches.length} plugins are named ${typed}: name one as ${(matches[0] as PluginInfo).id}.`,
    );
  }
  return typed;
}

async function marketplaceCommand(
  manager: PluginManager,
  projectDir: string | null,
  words: readonly string[],
): Promise<string> {
  const verb = (words[0] ?? "list").toLowerCase();
  const arg = words.slice(1).join(" ");
  switch (verb) {
    case "list": {
      const listed = await manager.list(projectDir);
      return listed.marketplaces.length === 0
        ? "No marketplaces configured. Add one with /plugin marketplace add <source>."
        : ["Configured marketplaces:", "", ...listed.marketplaces.map(marketplaceLine)].join("\n");
    }
    case "add": {
      if (arg === "")
        throw new CommandError(
          "plugin",
          "Give its source: /plugin marketplace add owner/repo, a URL or ./path",
        );
      const added = await manager.marketplaceAdd(projectDir, arg);
      return `Added marketplace ${added.name}. See its plugins with /plugin marketplace browse ${added.name}.`;
    }
    case "update": {
      const updated = await manager.marketplaceUpdate(arg === "" ? null : arg);
      return updated.length === 1
        ? `Updated marketplace ${updated[0]?.name}.`
        : `Updated ${updated.length} marketplaces.`;
    }
    case "remove":
    case "rm": {
      if (arg === "")
        throw new CommandError("plugin", "Name the marketplace: /plugin marketplace remove <name>");
      const removed = await manager.marketplaceRemove(arg);
      return `Removed marketplace ${arg}.${removed.length === 0 ? "" : ` Uninstalled its plugins: ${removed.join(", ")}.`}`;
    }
    case "browse": {
      if (arg === "")
        throw new CommandError("plugin", "Name the marketplace: /plugin marketplace browse <name>");
      const browsed = await manager.marketplaceBrowse(projectDir, arg);
      if (browsed.entries.length === 0) return `${arg} lists no plugins.`;
      return [
        `Plugins in ${arg}:`,
        "",
        ...browsed.entries.map(
          (entry) =>
            `- **${entry.id}**${entry.version === null ? "" : ` ${entry.version}`}${entry.installed ? " (installed)" : ""}${entry.description === null ? "" : `: ${entry.description}`}${entry.fetchable ? "" : ` Cannot be installed: ${entry.reason ?? ""}`}`,
        ),
        "",
        "Install one with /plugin install <name>@<marketplace>.",
      ].join("\n");
    }
    default:
      throw new CommandError(
        "plugin",
        `Unknown /plugin marketplace ${verb}. Use add, list, update, remove or browse.`,
      );
  }
}
