/**
 * Round 9: `/reload-plugins`, as Claude Code documents it (code.claude.com/docs/en/plugins,
 * "Reload plugins"): applies plugin changes to the session it is typed in, without a restart, and
 * says what it reloaded. In dawg the session's skills and commands, hooks and the plugins' `bin/`
 * folders change at once; agents, workflows, output styles, MCP servers and language servers reach
 * sessions opened afterwards (documented for MCP and LSP servers in sessions that are not a
 * terminal, which is every dawg session's client but the CLI; the same in the CLI, by choice).
 */
import type { SlashCommand } from "../commands/types.ts";

export const reloadPluginsCommand: SlashCommand = {
  name: "reload-plugins",
  description: "Apply plugin changes to this session",
  argumentHint: null,
  async run(ctx) {
    const counts = await ctx.session.reloadPlugins();
    const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    const lines = [
      `Reloaded: ${plural(counts.plugins, "plugin", "plugins")} · ${plural(counts.skills, "skill", "skills")} · ${plural(counts.hooks, "hook", "hooks")}`,
    ];
    if (counts.errors > 0) {
      lines.push(
        `${plural(counts.errors, "plugin", "plugins")} could not load. Run /plugin for details.`,
      );
    }
    lines.push(
      "Agents, workflows, output styles, MCP servers and language servers from plugins reach sessions opened from now on.",
    );
    return { kind: "output", text: lines.join("\n") };
  },
};
