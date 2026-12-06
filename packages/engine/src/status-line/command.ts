/**
 * `/statusline [what to show]`: the simple form of Claude Code's command. It starts a turn that
 * asks the agent to write a status line script in `~/.dawg` and point `statusLine` in
 * `~/.dawg/settings.json` at it; the file edits ask for permission as usual. dawg's own folder,
 * so the command runs without consent and Claude Code's files stay untouched.
 */
import type { SlashCommand } from "../commands/types.ts";
import { RuntimeError } from "../runtime/errors.ts";

export function statusLinePrompt(request: string): string {
  const wanted =
    request.trim() === ""
      ? "the model, the working directory's name and the share of the context window in use"
      : request.trim();
  return [
    `Set up a status line for dawg-code that shows ${wanted}.`,
    "",
    "- Write the script to ~/.dawg/statusline.sh and make it executable. Never write under any .claude folder.",
    "- dawg-code runs it after each reply and passes the session as JSON on standard input: model.display_name, workspace.current_dir, workspace.project_dir, context_window.used_percentage (null before the first reply), context_window.context_window_size, output_style.name, session_id and more. Read fields with jq when it is installed, with a fallback for null or missing values.",
    "- Print one short line (several lines are allowed). ANSI colours are fine. Keep it fast: it is stopped after 5 seconds.",
    '- Then set "statusLine": {"type": "command", "command": "~/.dawg/statusline.sh"} in ~/.dawg/settings.json, keeping everything else in that file.',
    "- Test the script with a sample JSON input before you finish, and say what it shows.",
  ].join("\n");
}

export const statusLineCommand: SlashCommand = {
  name: "statusline",
  description: "Have the agent write a status line script and set it up",
  argumentHint: "[what to show]",
  run(ctx) {
    if (ctx.session.busy) {
      throw new RuntimeError("SessionBusy", "/statusline has to wait until the current turn ends.");
    }
    return {
      kind: "prompt",
      prompt: { content: [{ type: "text", text: statusLinePrompt(ctx.args) }] },
      text: "Setting up a status line in ~/.dawg.",
    };
  },
};
