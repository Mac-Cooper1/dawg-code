/**
 * Round 6: scheduled prompts, `/loop` and Monitor in the compatibility report (scheduled-tasks
 * docs). The tools themselves need no file, so the items are the files that change them:
 *
 * - a settings file whose `env` sets CLAUDE_CODE_DISABLE_CRON (CronCreate and `/loop` are
 *   unavailable and scheduled prompts stop firing; CronList and CronDelete still work) or
 *   CLAUDE_CODE_LOOP_KEEPALIVE (a self-paced loop gets one more iteration when it stops
 *   scheduling). dawg reads both from its own and Claude Code's settings files and from its
 *   environment, with the precedence `./switches.ts` describes: the kill switch on anywhere
 *   stays on, and the keep-alive comes only from the person's own files;
 * - a `loop.md`, the prompt `/loop` runs when given none (project `.dawg/` or `.claude/`, then
 *   the same in the home folder; the first 25,000 bytes);
 * - `.claude/scheduled_tasks.json`, where Claude Code keeps durable tasks, which dawg does not
 *   have: a session's scheduled prompts are kept with the session and come back on resume.
 */
import { join, resolve } from "node:path";
import type { CompatItem, CompatSource } from "@dawg/protocol";
import { displayPath, readText } from "../report/files.ts";
import type { ReportContext } from "../report/types.ts";
import { settingsFilePaths } from "../settings/load.ts";
import { readSettingsFile } from "../settings/parse.ts";
import { DISABLE_CRON_ENV, envSwitchOn, LOOP_KEEPALIVE_ENV } from "./switches.ts";

export { DISABLE_CRON_ENV, envSwitchOn, LOOP_KEEPALIVE_ENV };
/** The most of a loop.md that `/loop` uses (engine/src/schedule/loop-prompt.ts). */
export const LOOP_FILE_MAX_BYTES = 25_000;

const NOTES: Record<string, [on: string, off: string]> = {
  [DISABLE_CRON_ENV]: [
    "Turns scheduled prompts off: CronCreate and /loop are unavailable and scheduled prompts stop firing; CronList and CronDelete still work.",
    "Set to a value that does not turn scheduled prompts off. It cannot turn them back on where another settings file or the environment turns them off.",
  ],
  [LOOP_KEEPALIVE_ENV]: [
    "When an iteration of a self-paced /loop ends without scheduling the next, the loop gets one more iteration about 20 minutes later.",
    "Set, but to a value that leaves the keep-alive off.",
  ],
};

async function envItems(context: ReportContext): Promise<CompatItem[]> {
  const homeDir = resolve(context.homeDir);
  const projectDir = context.projectDir === null ? null : resolve(context.projectDir);
  const items: CompatItem[] = [];
  for (const spec of settingsFilePaths(projectDir, homeDir)) {
    const read = await readSettingsFile(spec.path, spec.origin);
    if (!read.exists) continue;
    for (const name of [DISABLE_CRON_ENV, LOOP_KEEPALIVE_ENV]) {
      const value = read.env[name];
      if (value === undefined) continue;
      const [on, off] = NOTES[name] as [string, string];
      // The keep-alive comes only from the person's own files (./switches.ts).
      if (name === LOOP_KEEPALIVE_ENV && spec.source !== "user") {
        items.push({
          kind: "other",
          name: `${name} in ${displayPath(spec.path, context)}`,
          source: { path: spec.path, origin: spec.origin, scope: spec.source },
          status: "not-supported",
          notes: [
            "Not used: a project's settings cannot keep loops going. Set it in your user settings or your environment.",
          ],
        });
        continue;
      }
      items.push({
        kind: "other",
        name: `${name} in ${displayPath(spec.path, context)}`,
        source: { path: spec.path, origin: spec.origin, scope: spec.source },
        status: "loaded",
        notes: [envSwitchOn(value) ? on : off],
      });
    }
  }
  return items;
}

/** The loop.md files, in the order `/loop` looks for one; the first found is the one used. */
function loopFiles(context: ReportContext): CompatSource[] {
  const home = resolve(context.homeDir);
  const files: CompatSource[] = [];
  if (context.projectDir !== null) {
    const project = resolve(context.projectDir);
    files.push(
      { path: join(project, ".dawg", "loop.md"), origin: "dawg", scope: "project" },
      { path: join(project, ".claude", "loop.md"), origin: "claude", scope: "project" },
    );
  }
  files.push(
    { path: join(home, ".dawg", "loop.md"), origin: "dawg", scope: "user" },
    { path: join(home, ".claude", "loop.md"), origin: "claude", scope: "user" },
  );
  // A project in the home folder: its files are the user's, listed once.
  return files.filter((f, i) => files.findIndex((g) => g.path === f.path) === i);
}

async function loopItems(context: ReportContext): Promise<CompatItem[]> {
  const items: CompatItem[] = [];
  let used: string | null = null;
  for (const source of loopFiles(context)) {
    const read = await readText(source.path);
    if (read.kind === "missing") continue;
    const name = `Loop prompt: ${displayPath(source.path, context)}`;
    if (read.kind === "invalid") {
      items.push({ kind: "other", name, source, status: "invalid", notes: [read.message] });
      continue;
    }
    const notes: string[] = [];
    if (used === null) {
      used = source.path;
      notes.push("/loop with no prompt runs this file, read again at each run.");
      if (Buffer.byteLength(read.text, "utf8") > LOOP_FILE_MAX_BYTES) {
        notes.push(`Only its first ${LOOP_FILE_MAX_BYTES.toLocaleString("en-US")} bytes are used.`);
      }
    } else {
      notes.push(`Not used: /loop takes the first one it finds, ${displayPath(used, context)}.`);
    }
    items.push({ kind: "other", name, source, status: "loaded", notes });
  }
  return items;
}

async function durableTasks(context: ReportContext): Promise<CompatItem[]> {
  if (context.projectDir === null) return [];
  const path = join(resolve(context.projectDir), ".claude", "scheduled_tasks.json");
  if ((await readText(path)).kind === "missing") return [];
  return [
    {
      kind: "other",
      name: `Durable scheduled tasks: ${displayPath(path, context)}`,
      source: { path, origin: "claude", scope: "project" },
      status: "not-supported",
      notes: [
        "dawg does not read Claude Code's durable tasks. Its scheduled prompts belong to a session, come back when the session is resumed, and run only while dawg is open.",
      ],
    },
  ];
}

export async function scheduleReportItems(context: ReportContext): Promise<CompatItem[]> {
  const parts = await Promise.all([envItems(context), loopItems(context), durableTasks(context)]);
  return parts.flat();
}
