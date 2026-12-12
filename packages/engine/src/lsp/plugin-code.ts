/**
 * Review (round 9): a plugin's language server runs only while its plugin is on, usable and
 * approved with the code it had when the session opened. A plugin updated in place (an unchanged
 * version, a local folder) keeps its path, so without this a restart, from Settings or after a
 * crash, would run the new, unapproved program. Nor does it run while its plugin waits (a value
 * it needs, or a plugin it depends on): such a plugin runs none of its parts. The manager asks
 * before every start (./manager.ts, `mayStart`).
 */
import type { PluginComponents } from "@dawg/compat";
import type { PluginCode } from "./manager.ts";

/**
 * The check for a session's plugins: `found` is what the session opened with, and `resolve`
 * reads the plugins as they are now, the same way.
 */
export function pluginCode(
  found: Pick<PluginComponents, "plugins">,
  resolve: () => Promise<Pick<PluginComponents, "plugins"> | null>,
): PluginCode {
  return {
    hashes: new Map(found.plugins.map((plugin) => [plugin.id, plugin.read.codeHash] as const)),
    check: async (pluginId, codeHash) => {
      const now = await resolve().catch(() => null);
      const plugin = now?.plugins.find((p) => p.id === pluginId);
      return (
        plugin?.enabled === true &&
        plugin.read.problems.length === 0 &&
        plugin.waiting.length === 0 &&
        plugin.consent !== "needs-approval" &&
        plugin.read.codeHash === codeHash
      );
    },
  };
}
