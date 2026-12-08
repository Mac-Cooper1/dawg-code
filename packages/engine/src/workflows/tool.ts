/**
 * The `Workflow` tool (the Agent SDK reference's `Workflow` entry; code.claude.com/docs/en/
 * workflows): starts a workflow script in the background and returns at once. Its input is the
 * documented one: `script`, `name` or `scriptPath` (at least one; `scriptPath` first, then
 * `script`, then `name`), `args`, `resumeFromRunId`, and `title` and `description`, which are
 * accepted and not used.
 *
 * Permission: always judged (the tools reference marks it as needing permission). A prompt for it
 * carries the plan, script included (`PermissionRequest.workflow`), so the person can read what
 * will run first. A rule names a saved workflow by its name (`Workflow(audit-routes)`); any other
 * script by the whole digest of the script and its args, so "always allow" never covers a script
 * or args nobody saw. `Workflow` alone allows every workflow, as documented.
 *
 * Review (round 7):
 * - `permission` changes nothing. The plan it approves travels with the call
 *   (`ToolContext.approvedWorkflow`), and the run starts only if it still matches (./manager.ts).
 *   A call it cannot work out still asks, and then runs nothing.
 * - A `scriptPath` file of the project's that is not a saved workflow is shown to the person
 *   before every run (`projectCode`); one that is a saved workflow needs its consent.
 * - With workflows turned off the call is refused before anyone is asked (`resolve`), and a
 *   session that opens with them off is not offered the tool (../runtime/session.ts).
 */
import path from "node:path";
import type { AnyTool, ToolContext, ToolOutput, ToolProbeContext } from "../contracts/tools.ts";
import type { WorkflowInput, WorkflowManager } from "./manager.ts";
import type { SavedWorkflow } from "./saved.ts";

function text(content: string, isError = false): ToolOutput {
  return { content: [{ type: "text", text: content }], ...(isError ? { isError: true } : {}) };
}

function oneLine(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The description lists the saved workflows the session found when it opened, so it stays fixed.
 * A project's are listed by name only: their text is someone else's words, and waits for the
 * person's approval before it reaches the model.
 */
function description(saved: readonly SavedWorkflow[]): string {
  const lines = [
    "Runs a workflow: a JavaScript script that starts many subagents and combines their results, in the background. Use one when a task needs more agents than you can coordinate turn by turn (a sweep over many files, a migration, research checked from several sides), or when the person asks for a workflow. The call returns at once with a run id; a note brings the result when the run ends. Do not wait for it or poll it.",
    "",
    "The script starts with `export const meta = { name: 'kebab-name', description: 'one line', phases: ['First', 'Second'] }`: a plain object literal of literal values, with phases optional. The rest is plain JavaScript with top-level await and return, and these functions:",
    "- agent(task, options?): starts one subagent on the task (a string with everything it needs) and resolves with its final message; with options.schema (a JSON Schema) it resolves with JSON that matches it. Resolves null when the agent is stopped or fails. Other options: label (shown to the person), agentType (a subagent type), model, effort, isolation: 'worktree'.",
    "- parallel([() => agent(...), ...]): runs tasks at once and resolves with their results in order; a task that throws gives null.",
    "- pipeline(items, item => agent(...), (previous, item) => agent(...)): runs each item through the steps, items side by side; null stops an item.",
    "- phase(title): groups the agents that follow under a title the person sees; give meta.phases the same titles.",
    "- log(...values): shows a line to the person. The global args holds the call's args (undefined when none).",
    "The script has no file, shell or network access and cannot import anything: agents do the work. Date.now(), Math.random() and new Date() without an argument throw, so a relaunch repeats the same calls; pass a timestamp in args. At most 4,096 items per parallel() or pipeline() call and 1,000 agent() calls per run. The return value is the run's result: keep it to what the person needs.",
    "",
    "To relaunch a run that failed or was stopped, pass resumeFromRunId with its run id and the script (edited or not); agents that completed are not run again, up to the first call that differs. Every agent works under the session's permissions, so its tool calls may ask the person.",
  ];
  const usable = saved.filter(
    (s) => s.problem === null && s.shadowedBy === null && s.parsed !== null,
  );
  if (usable.length > 0) {
    lines.push("", "Saved workflows (run with name):");
    for (const s of usable) {
      lines.push(
        // Round 7 follow-up: a plugin's, which the person installed and approved.
        s.plugin !== null
          ? `- ${s.name} (from the plugin ${s.plugin.name}): ${oneLine(s.parsed?.meta.description ?? "", 300)}`
          : s.source.scope === "user"
            ? `- ${s.name}: ${oneLine(s.parsed?.meta.description ?? "", 300)}`
            : `- ${s.name} (from the project's files; runs only once the person has approved it)`,
      );
    }
  }
  return lines.join("\n");
}

export const WORKFLOW_TOOL_NAME = "Workflow";

export function makeWorkflowTool(manager: WorkflowManager): AnyTool {
  const tool: AnyTool = {
    name: WORKFLOW_TOOL_NAME,
    description: description(manager.saved.all),
    inputSchema: {
      type: "object",
      properties: {
        script: {
          type: "string",
          description: "The workflow script: export const meta first, then the body.",
        },
        name: {
          type: "string",
          description: "The name of a saved workflow to run, instead of a script.",
        },
        scriptPath: {
          type: "string",
          description:
            "A script file to run, instead of a script; the session must be allowed to read it.",
        },
        args: {
          description: "Input for the script, which it reads as the global args.",
        },
        resumeFromRunId: {
          type: "string",
          description:
            "The run id of an earlier run of this session to relaunch from its recorded results.",
        },
        title: { type: "string", description: "Not used." },
        description: { type: "string", description: "Not used." },
      },
      additionalProperties: false,
    },
    readOnly: false,
    // Refusals that need no one's answer come before the prompt: workflows turned off, and a
    // script or saved workflow that cannot run. A `scriptPath` file is left to `execute`, which
    // first checks the session may read it: its errors could quote it.
    resolve(input: WorkflowInput, ctx: ToolProbeContext) {
      const off = manager.off();
      if (off !== null) return { error: off };
      if ((input.scriptPath ?? "").trim() === "") {
        const resolved = manager.resolve(input, ctx.cwd, ctx.workingDirectories);
        if ("error" in resolved) return { error: resolved.error };
      }
      return { tool, input: input as Record<string, unknown> };
    },
    permission(input: WorkflowInput, ctx: ToolProbeContext) {
      const resolved = manager.resolve(input, ctx.cwd, ctx.workingDirectories);
      // A call that cannot be worked out still asks; with no plan approved, it runs nothing.
      if ("error" in resolved) return { kind: "other", specifier: null };
      return {
        kind: "other",
        specifier: resolved.specifier,
        workflow: resolved.plan,
        ...(resolved.projectCode === null ? {} : { projectCode: resolved.projectCode }),
      };
    },
    async execute(input: WorkflowInput, ctx: ToolContext): Promise<ToolOutput> {
      if (manager.sessionId === null || ctx.sessionId !== manager.sessionId) {
        return text(
          "A subagent cannot start a workflow, and a workflow cannot start another. Do the work yourself, or report back what needs one.",
          true,
        );
      }
      const scriptPath = (input.scriptPath ?? "").trim();
      if (scriptPath !== "") {
        const file = path.resolve(ctx.cwd, scriptPath);
        const decision =
          ctx.readDecision?.(file) ??
          (ctx.workingDirectories.some((dir) => isWithin(file, dir)) ? "allow" : "ask");
        if (decision !== "allow") {
          return text(
            `A workflow can start only from a script file this session may already read, and ${file} is not one. Ask the user to add its folder (/add-dir) or a Read allow rule for it, or pass the script itself as script.`,
            true,
          );
        }
      }
      const result = await manager.launch(input, ctx.cwd, ctx.approvedWorkflow);
      if (!result.ok) {
        return text(
          result.output === undefined
            ? result.error
            : `${JSON.stringify(result.output, null, 2)}\n\nThe script did not run: ${result.error}`,
          true,
        );
      }
      return text(
        `${JSON.stringify(result.output, null, 2)}\n\nThe run works in the background. A note will bring its result when it ends; carry on with other work meanwhile, and do not wait for it or check on it.`,
      );
    },
  };
  return tool;
}
