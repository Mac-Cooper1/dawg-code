/**
 * `/keybindings`: makes `~/.dawg/keybindings.json` when there is none (the one file dawg writes
 * outside a project) and says where it is. The app and the command-line tool then open it; both
 * read it, and Claude Code's `~/.claude/keybindings.json` under it, and pick up changes at once.
 */
import { createKeybindingsFile } from "@dawg/compat";
import { CommandError, type SlashCommand } from "../commands/types.ts";
import { displayFile as showPath } from "../output-styles/paths.ts";

export const keybindingsCommand: SlashCommand = {
  name: "keybindings",
  description: "Open your keyboard shortcuts file, making it first if needed",
  argumentHint: null,
  async run(ctx) {
    if (ctx.args !== "") throw new CommandError(ctx.name, "/keybindings takes no arguments.");
    const file = await createKeybindingsFile(ctx.homeDir);
    const where = showPath(file.path, ctx.session.cwd, ctx.homeDir);
    return {
      kind: "output",
      text: file.created
        ? `Made ${where}. Add bindings there; they apply as soon as you save.`
        : `Your keyboard shortcuts are in ${where}. Changes apply as soon as you save.`,
    };
  },
};
