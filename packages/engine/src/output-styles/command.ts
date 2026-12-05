/**
 * `/output-style [name]`: with no name, lists the styles and says which one this session uses
 * and which one new sessions get; with a name, saves it as the project's choice in
 * `.dawg/settings.local.json` (never a `.claude` file). The session keeps its style until its next
 * compaction, so its prompt prefix stays the same bytes; a new session uses the new one at once.
 */
import { findOutputStyle, writeOutputStyleSetting } from "@dawg/compat";
import { type CommandContext, CommandError, type SlashCommand } from "../commands/types.ts";
import { listOutputStyles } from "./list.ts";
import { displayFile as showPath } from "./paths.ts";

/** Said wherever a style is chosen. */
export const STYLE_TAKES_EFFECT =
  "A new style takes effect at the next session or compaction; /compact switches this session now.";

async function run(ctx: CommandContext) {
  const s = ctx.session;
  // The session's plugins' styles too, so one of theirs can be listed and chosen.
  const folders = {
    homeDir: ctx.homeDir,
    cwd: s.cwd,
    projectDir: s.projectDir,
    extraFolders: s.outputStyleFolders,
  };
  const listing = await listOutputStyles(folders);
  const active = s.outputStyle.name;
  if (ctx.args === "") {
    const lines = [`This session uses the output style “${active}”.`];
    if (listing.selected.name !== active) {
      lines.push(`New sessions use “${listing.selected.name}”.`);
    }
    if (listing.selected.unknown && listing.selected.value !== null) {
      lines.push(`No style is called “${listing.selected.value}”, so the default is used.`);
    }
    lines.push("", "Styles:");
    for (const style of listing.styles) {
      if (style.status === "overridden" || style.status === "invalid") continue;
      const from =
        style.source === null ? "built in" : showPath(style.source.path, s.cwd, ctx.homeDir);
      const what = style.description === null ? "" : `: ${style.description}`;
      lines.push(`- ${style.name} (${from})${what}`);
    }
    lines.push("", `Choose one with /output-style <name>. ${STYLE_TAKES_EFFECT}`);
    return { kind: "output" as const, text: lines.join("\n") };
  }
  const found = findOutputStyle(ctx.args, listing.set);
  if (found === null) {
    const names = listing.styles
      .filter((style) => style.status !== "overridden" && style.status !== "invalid")
      .map((style) => style.name);
    throw new CommandError(
      ctx.name,
      `No output style is called “${ctx.args}”. Styles: ${names.join(", ")}.`,
    );
  }
  const written = await writeOutputStyleSetting(found.name, "local", {
    projectDir: s.projectDir,
    homeDir: ctx.homeDir,
  });
  const after = await listOutputStyles(folders);
  const where = showPath(written.path, s.cwd, ctx.homeDir);
  const lines = [`Saved “${found.name}” as this project's output style in ${where}.`];
  if (after.selected.name !== found.name) {
    lines.push(`A setting that takes precedence chooses “${after.selected.name}” instead.`);
  }
  lines.push(STYLE_TAKES_EFFECT);
  return { kind: "output" as const, text: lines.join(" ") };
}

export const outputStyleCommand: SlashCommand = {
  name: "output-style",
  description: "Show the output styles, or choose one for this project",
  argumentHint: "[style]",
  run,
};
