/**
 * Plugins in the compatibility report: one item per installed plugin that applies, one per part
 * of each plugin that is on (its source names the plugin), and one per plugin or marketplace a
 * settings file asks for that the person has not installed or added.
 */
import path from "node:path";
import type { CompatItem, CompatItemKind, CompatSource, PluginComponent } from "@dawg/protocol";
import type { ReportContext, ReportProvider } from "../report/types.ts";
import { pluginInfo, resolvePlugins } from "./resolve.ts";

const KINDS: Record<PluginComponent["kind"], CompatItemKind> = {
  command: "command",
  skill: "skill",
  agent: "agent",
  hook: "hook",
  "mcp-server": "mcp-server",
  other: "other",
};

function settingsSource(file: string, context: ReportContext): CompatSource {
  const home = path.resolve(context.homeDir);
  const origin = file.split(path.sep).includes(".dawg") ? "dawg" : "claude";
  const scope = file.endsWith("settings.local.json")
    ? "local"
    : file.startsWith(path.join(home, ".claude")) || file.startsWith(path.join(home, ".dawg"))
      ? "user"
      : "project";
  return { path: file, origin, scope };
}

export const pluginsReportProvider: ReportProvider = async (context) => {
  const storeRoot = context.storeRoot ?? path.join(path.resolve(context.homeDir), ".dawg");
  const found = await resolvePlugins({
    homeDir: context.homeDir,
    storeRoot,
    projectDir: context.projectDir,
  });
  const items: CompatItem[] = [];
  for (const plugin of found.plugins) {
    const info = pluginInfo(plugin, found.plugins);
    const source: CompatSource = {
      path: plugin.read.manifestPath ?? plugin.record.installPath,
      origin: plugin.installedBy,
      scope: plugin.record.scope,
      plugin: plugin.id,
    };
    items.push({
      kind: "other",
      name: `Plugin: ${plugin.id}${info.version === null ? "" : ` (${info.version})`}`,
      source,
      status: info.status,
      notes: info.notes,
    });
    if (!plugin.enabled || plugin.read.problems.length > 0) continue;
    for (const part of info.components) {
      items.push({
        kind: KINDS[part.kind],
        name: part.name,
        source,
        status: part.status,
        notes:
          part.kind === "hook" || part.kind === "mcp-server"
            ? [`Runs ${part.detail}.`, ...part.notes]
            : part.notes,
      });
    }
  }
  for (const offer of found.offers) {
    items.push({
      kind: "other",
      name: offer.kind === "plugin" ? `Plugin: ${offer.name}` : `Plugin marketplace: ${offer.name}`,
      source: settingsSource(offer.declaredIn, context),
      status:
        offer.kind === "marketplace" && offer.source === null ? "not-supported" : "needs-approval",
      notes:
        offer.kind === "plugin"
          ? [
              "Turned on here but not installed: dawg never installs it by itself. Install it from Settings → Plugins or with dawg plugin install.",
            ]
          : offer.source === null
            ? found.settings.marketplaces.flatMap((m) =>
                m.name === offer.name && !m.source.ok ? [m.source.reason] : [],
              )
            : [
                `Named here but not added: dawg never fetches it by itself. Add it from Settings → Plugins (source ${offer.source}).`,
              ],
    });
  }
  const installed = new Set(found.plugins.map((plugin) => plugin.id));
  for (const setting of found.settings.decided.values()) {
    if (setting.enabled || installed.has(setting.id)) continue;
    items.push({
      kind: "other",
      name: `Plugin: ${setting.id}`,
      source: settingsSource(setting.path, context),
      status: "loaded",
      notes: ["Turned off in this file, and not installed."],
    });
  }
  for (const marketplace of found.settings.marketplaces) {
    if (found.offers.some((o) => o.kind === "marketplace" && o.name === marketplace.name)) continue;
    items.push({
      kind: "other",
      name: `Plugin marketplace: ${marketplace.name}`,
      source: settingsSource(marketplace.path, context),
      status: "loaded",
      notes: ["dawg knows this marketplace already."],
    });
  }
  for (const problem of found.settings.problems) {
    items.push({
      kind: "other",
      name: "Plugin settings",
      source: settingsSource(problem.path, context),
      status: "invalid",
      notes: [problem.message],
    });
  }
  return items;
};
