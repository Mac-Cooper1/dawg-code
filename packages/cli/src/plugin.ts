/**
 * `dawg plugin …`, mirroring `claude plugin …` from Claude Code's plugins reference ("CLI
 * commands"): install, uninstall, enable, disable, update, list, validate, and `marketplace add |
 * list | update | remove`. dawg adds `approve`, for the code of plugins Claude Code installed, and
 * `marketplace browse`.
 *
 * The work is the engine's PluginManager (packages/engine/src/plugins), the same one the app and
 * `/plugin` use. Installing shows what the plugin holds first and asks; with nobody to ask
 * (standard input or output is not a terminal) it needs `--yes`, which is the approval.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { MARKETPLACE_PATH, pluginNameProblem, readMarketplace, readPlugin } from "@dawg/compat";
import {
  componentLine,
  marketplaceLine,
  PluginManager,
  pluginLine,
  previewText,
  RuntimeError,
} from "@dawg/engine";
import type { PluginInfo, PluginScope } from "@dawg/protocol";
import { resolvePaths } from "./engine.ts";
import { EXIT } from "./exit-codes.ts";
import type { Io } from "./io.ts";

export const PLUGIN_HELP = `Usage: dawg plugin <command> [options]

Commands:
  install <plugin> [-s scope] [-y]  Install from a marketplace (name or name@marketplace), a
                                    folder, a git URL or a GitHub owner/repo. Shows what it
                                    holds and asks first; -y (--yes) installs without asking
  uninstall <plugin> [-s scope] [--keep-data]
                                    Remove an installed plugin (also: remove, rm)
  enable <plugin> [-s scope]        Turn a plugin on (written to dawg's settings)
  disable <plugin> [-s scope]       Turn a plugin off; -a (--all) turns off every one
  update <plugin> [-s scope]        Fetch it again; changed code waits for your approval
  approve <plugin> [-y]             Approve a plugin's code (one Claude Code installed, or one
                                    whose update changed it)
  list [--json]                     Installed plugins, and what settings ask for
  validate <path>                   Check a plugin or marketplace folder
  marketplace add <source>          Add a marketplace: owner/repo, a git URL, a URL to a
                                    marketplace.json, or a folder
  marketplace list [--json]         Known marketplaces
  marketplace update [name]         Fetch one marketplace again, or all of them
  marketplace remove <name>         Remove a marketplace and the plugins installed from it
  marketplace browse <name>         The plugins a marketplace lists

Scopes: user (the default; ~/.dawg/settings.json), project (.dawg/settings.json) or local
(.dawg/settings.local.json). Sessions opened after a change see it.
`;

class UsageError extends Error {}

interface Parsed {
  words: string[];
  scope: PluginScope | undefined;
  flags: Set<string>;
}

const FLAGS = new Set(["--yes", "--keep-data", "--json", "--all", "--help"]);
const SHORT: Record<string, string> = { "-y": "--yes", "-a": "--all", "-h": "--help" };

function parse(argv: readonly string[]): Parsed {
  const words: string[] = [];
  const flags = new Set<string>();
  let scope: PluginScope | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "-s" || arg === "--scope" || arg.startsWith("--scope=")) {
      const value = arg.startsWith("--scope=") ? arg.slice("--scope=".length) : argv[++i];
      if (value !== "user" && value !== "project" && value !== "local") {
        throw new UsageError("--scope takes user, project or local.");
      }
      scope = value;
    } else if (arg.startsWith("-") && arg !== "-") {
      const flag = SHORT[arg] ?? arg;
      if (!FLAGS.has(flag)) throw new UsageError(`Unknown option ${arg}.`);
      flags.add(flag);
    } else words.push(arg);
  }
  return { words, scope, flags };
}

/** Markdown from the shared text helpers, as plain text for a terminal. */
function plain(lines: readonly string[]): string {
  return `${lines.join("\n").replace(/\*\*/g, "").replace(/`/g, "")}\n`;
}

export interface PluginCliDeps {
  manager?: PluginManager;
  /** Asks a yes-or-no question; default reads a line from the terminal. */
  confirm?: (question: string) => Promise<boolean>;
}

function terminalConfirm(io: Io): ((question: string) => Promise<boolean>) | null {
  if (io.stdin.isTTY !== true || io.stdout.isTTY !== true) return null;
  return (question) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: io.stdin, output: io.stdout });
      rl.question(`${question} [y/N] `, (answer) => {
        rl.close();
        resolve(/^y(es)?$/i.test(answer.trim()));
      });
    });
}

/** A plugin as typed: "name@marketplace", or a name only one installed plugin has. */
async function resolveId(
  manager: PluginManager,
  projectDir: string,
  typed: string,
): Promise<string> {
  if (typed.includes("@")) return typed;
  const { plugins } = await manager.list(projectDir);
  const matches = plugins.filter((p) => p.name === typed);
  if (matches.length > 1) {
    throw new UsageError(
      `${matches.length} plugins are named ${typed}: name one as ${(matches[0] as PluginInfo).id}.`,
    );
  }
  return matches[0]?.id ?? typed;
}

export async function runPlugin(
  argv: readonly string[],
  io: Io,
  deps: PluginCliDeps = {},
): Promise<number> {
  const out = (text: string) => io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  try {
    const { words, scope, flags } = parse(argv);
    const verb = words[0];
    if (verb === undefined || verb === "help" || flags.has("--help")) {
      io.stdout.write(PLUGIN_HELP);
      return verb === undefined && !flags.has("--help") ? EXIT.usage : EXIT.ok;
    }
    const paths = resolvePaths(io.env);
    const manager =
      deps.manager ?? new PluginManager({ homeDir: paths.homeDir, storeRoot: paths.dawgHome });
    const projectDir = path.resolve(io.cwd);
    const target = words[1];
    const need = (what: string): string => {
      if (target === undefined)
        throw new UsageError(`Name the ${what}: dawg plugin ${verb} <${what}>`);
      return target;
    };
    const confirm = deps.confirm ?? terminalConfirm(io);

    switch (verb) {
      case "install":
      case "i": {
        const preview = await manager.preview(projectDir, need("plugin"));
        out(plain(previewText(preview)));
        if (preview.status === "invalid") {
          io.stderr.write(`dawg plugin: ${preview.id} cannot be installed.\n`);
          return EXIT.error;
        }
        if (!flags.has("--yes")) {
          if (confirm === null) {
            io.stderr.write(
              "dawg plugin: nothing to ask here. Read what it holds above, then run again with --yes to install it.\n",
            );
            return EXIT.usage;
          }
          if (!(await confirm(`Install ${preview.id}?`))) {
            out("Not installed.");
            return EXIT.ok;
          }
        }
        const result = await manager.install(projectDir, preview.previewId, scope ?? "user");
        out(
          `Installed ${result.plugin.id} (scope: ${result.plugin.scope}). ${
            result.settingsPath === null
              ? `It is off until you turn it on: dawg plugin enable ${result.plugin.id}.`
              : `Turned on in ${result.settingsPath}.`
          }`,
        );
        return EXIT.ok;
      }
      case "uninstall":
      case "remove":
      case "rm": {
        const id = await resolveId(manager, projectDir, need("plugin"));
        const result = await manager.remove(projectDir, id, scope, flags.has("--keep-data"));
        out(`Uninstalled ${id} (scope: ${result.scope}).`);
        return EXIT.ok;
      }
      case "enable":
      case "disable": {
        if (verb === "disable" && flags.has("--all")) {
          const { plugins } = await manager.list(projectDir);
          const on = plugins.filter((p) => p.enabled);
          for (const plugin of on) await manager.setEnabled(projectDir, plugin.id, false, scope);
          out(
            on.length === 0 ? "No plugin is on." : `Turned off ${on.map((p) => p.id).join(", ")}.`,
          );
          return EXIT.ok;
        }
        const id = await resolveId(manager, projectDir, need("plugin"));
        const result = await manager.setEnabled(projectDir, id, verb === "enable", scope);
        out(`${id} is ${verb === "enable" ? "on" : "off"} (written to ${result.path}).`);
        if (verb === "enable" && result.plugin?.consent === "needs-approval") {
          out(`Its code waits for your approval: dawg plugin approve ${id}`);
        }
        return EXIT.ok;
      }
      case "update": {
        const id = await resolveId(manager, projectDir, need("plugin"));
        const result = await manager.update(projectDir, id, scope);
        if (!result.changed) {
          out(`${id} is already at the latest version (${result.to ?? "unknown"}).`);
        } else {
          out(`Updated ${id} from ${result.from ?? "unknown"} to ${result.to ?? "unknown"}.`);
          if (result.plugin.consent === "needs-approval") {
            out(`Its code changed, so it waits for your approval: dawg plugin approve ${id}`);
          }
        }
        return EXIT.ok;
      }
      case "approve": {
        const id = await resolveId(manager, projectDir, need("plugin"));
        const { plugins } = await manager.list(projectDir);
        const plugin = plugins.find((p) => p.id === id);
        if (plugin === undefined) throw new UsageError(`${id} is not installed here.`);
        if (plugin.codeHash === null || plugin.consent !== "needs-approval") {
          out(`${id} has nothing waiting for approval.`);
          return EXIT.ok;
        }
        out(
          plain([
            `${id} runs this code, and may run any file in the plugin:`,
            "",
            ...plugin.components.filter((c) => c.code).map(componentLine),
            "",
            "Approving covers these parts and every file in the plugin as it is now.",
          ]),
        );
        if (!flags.has("--yes")) {
          if (confirm === null) {
            io.stderr.write(
              "dawg plugin: nothing to ask here. Run again with --yes to approve it.\n",
            );
            return EXIT.usage;
          }
          if (!(await confirm(`Approve ${id}'s code?`))) {
            out("Not approved.");
            return EXIT.ok;
          }
        }
        await manager.approve(projectDir, id, plugin.codeHash);
        out(`Approved ${id}'s code. Sessions opened from now on run it.`);
        return EXIT.ok;
      }
      case "list": {
        const listed = await manager.list(projectDir);
        if (flags.has("--json")) {
          out(JSON.stringify({ plugins: listed.plugins, offers: listed.offers }, null, 2));
          return EXIT.ok;
        }
        const lines =
          listed.plugins.length === 0
            ? ["No plugins installed."]
            : ["Installed plugins:", ...listed.plugins.map(pluginLine)];
        if (listed.offers.length > 0) {
          lines.push("", "Asked for by settings, not installed or added:");
          for (const offer of listed.offers) {
            lines.push(
              offer.kind === "plugin"
                ? `- Plugin ${offer.name}: dawg plugin install ${offer.name}`
                : `- Marketplace ${offer.name}${offer.source === null ? "" : `: dawg plugin marketplace add ${offer.source}`}`,
            );
          }
        }
        out(plain(lines));
        return EXIT.ok;
      }
      case "validate":
        return await validate(path.resolve(io.cwd, need("path")), paths.dawgHome, io);
      case "marketplace":
      case "marketplaces":
        return await marketplace(manager, projectDir, words.slice(1), flags, io);
      default:
        throw new UsageError(`Unknown command ${verb}. Run dawg plugin --help for the commands.`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`dawg plugin: ${error.message}\n`);
      return EXIT.usage;
    }
    if (error instanceof RuntimeError) {
      io.stderr.write(`dawg plugin: ${error.message}\n`);
      return error.code === "InvalidParams" ? EXIT.usage : EXIT.error;
    }
    throw error;
  }
}

async function marketplace(
  manager: PluginManager,
  projectDir: string,
  words: readonly string[],
  flags: ReadonlySet<string>,
  io: Io,
): Promise<number> {
  const out = (text: string) => io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  const verb = words[0] ?? "list";
  const arg = words[1];
  switch (verb) {
    case "list": {
      const { marketplaces } = await manager.list(projectDir);
      if (flags.has("--json")) out(JSON.stringify(marketplaces, null, 2));
      else if (marketplaces.length === 0) out("No marketplaces configured.");
      else out(plain(["Configured marketplaces:", ...marketplaces.map(marketplaceLine)]));
      return EXIT.ok;
    }
    case "add": {
      if (arg === undefined)
        throw new UsageError("Give its source: dawg plugin marketplace add <source>");
      const added = await manager.marketplaceAdd(projectDir, arg);
      out(
        `Added marketplace ${added.name}. See its plugins: dawg plugin marketplace browse ${added.name}`,
      );
      return EXIT.ok;
    }
    case "update": {
      const updated = await manager.marketplaceUpdate(arg ?? null);
      out(
        updated.length === 1
          ? `Updated marketplace ${updated[0]?.name}.`
          : `Updated ${updated.length} marketplaces.`,
      );
      return EXIT.ok;
    }
    case "remove":
    case "rm": {
      if (arg === undefined)
        throw new UsageError("Name the marketplace: dawg plugin marketplace remove <name>");
      const removed = await manager.marketplaceRemove(arg);
      out(
        `Removed marketplace ${arg}.${removed.length === 0 ? "" : ` Uninstalled its plugins: ${removed.join(", ")}.`}`,
      );
      return EXIT.ok;
    }
    case "browse": {
      if (arg === undefined)
        throw new UsageError("Name the marketplace: dawg plugin marketplace browse <name>");
      const { entries } = await manager.marketplaceBrowse(projectDir, arg);
      if (flags.has("--json")) {
        out(JSON.stringify(entries, null, 2));
        return EXIT.ok;
      }
      out(
        entries.length === 0
          ? `${arg} lists no plugins.`
          : plain([
              `Plugins in ${arg}:`,
              ...entries.map(
                (e) =>
                  `- ${e.id}${e.version === null ? "" : ` ${e.version}`}${e.installed ? " (installed)" : ""}${e.description === null ? "" : `: ${e.description}`}${e.fetchable ? "" : ` Cannot be installed: ${e.reason ?? ""}`}`,
              ),
            ]),
      );
      return EXIT.ok;
    }
    default:
      throw new UsageError(
        `Unknown command marketplace ${verb}. Use add, list, update, remove or browse.`,
      );
  }
}

/** `dawg plugin validate <path>`: a plugin folder, a marketplace folder, or a marketplace.json. */
async function validate(target: string, storeRoot: string, io: Io): Promise<number> {
  const out = (text: string) => io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(target);
  } catch {
    throw new UsageError(`Nothing at ${target}.`);
  }
  let problems: string[] = [];
  const isMarketplaceFile = info.isFile() && path.basename(target) === "marketplace.json";
  const marketplaceDir = isMarketplaceFile ? path.dirname(path.dirname(target)) : target;
  const hasMarketplace =
    isMarketplaceFile ||
    (await stat(path.join(target, MARKETPLACE_PATH)).then(
      () => true,
      () => false,
    ));
  if (hasMarketplace) {
    const read = await readMarketplace(marketplaceDir, isMarketplaceFile ? target : undefined);
    problems = [...read.problems];
    out(`Marketplace ${read.name ?? "(no name)"}: ${read.entries.length} plugins.`);
    for (const note of read.notes) out(`- ${note}`);
    for (const entry of read.entries) {
      if (entry.source.kind === "unfetchable") out(`- ${entry.name}: ${entry.source.reason}`);
    }
  } else if (info.isDirectory()) {
    const name = path.basename(target);
    const read = await readPlugin({
      root: target,
      id: `${pluginNameProblem(name) === null ? name : "plugin"}@direct`,
      origin: "dawg",
      scope: "user",
      storeRoot,
      projectDir: null,
    });
    problems = [...read.problems];
    out(
      plain([
        `Plugin ${read.name}${read.version === null ? "" : ` ${read.version}`}:`,
        ...read.components.map(componentLine),
      ]),
    );
    for (const note of read.notes) out(`- ${note}`);
  } else {
    throw new UsageError(`${target} is neither a plugin folder nor a marketplace.`);
  }
  if (problems.length > 0) {
    for (const problem of problems) io.stderr.write(`Invalid: ${problem}\n`);
    return EXIT.error;
  }
  out("Valid.");
  return EXIT.ok;
}
