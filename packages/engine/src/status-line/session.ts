/**
 * A main session's status line: reads the setting and consent before each run, builds the input
 * from the session, and runs on the documented triggers (code.claude.com/docs/en/statusline,
 * "When the status line updates"): when the session opens, after each reply, when a compaction
 * finishes, and when the permission mode or the model changes. Each run re-reads the setting.
 *
 * Round 9: also as soon as a settings file is saved, and with the lines the session's edits
 * added and removed.
 */
import { readStatusLineSetting, settingsFilePaths } from "@dawg/compat";
import type { StatusLine } from "@dawg/protocol";
import { FileWatcher, type WatchFolder } from "../hooks/file-watch.ts";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { CodeTrust } from "../trust/index.ts";
import { prField, repoField, type StatusLineState, statusLineInput } from "./input.ts";
import { StatusLineRunner as Runner, type StatusLineRunner } from "./runner.ts";
import { statusLineAllowed } from "./trust.ts";

export type { StatusLineRunner };

export interface StatusLineSession {
  homeDir: string;
  projectDir: string;
  cwd: string;
  trust: CodeTrust;
  env(): NodeJS.ProcessEnv;
  state(): Omit<StatusLineState, "version">;
  subscribe(listener: (event: LoggedEvent) => void): () => void;
  emit(statusLine: StatusLine | null): void;
  now(): number;
  /**
   * Added (round 6): runs before a command that may run, so `workspace.repo` is known without a
   * client watching the pull request (../pull-request/tracker.ts, `ensureRepo`).
   */
  prepare?(): Promise<void>;
  /**
   * Added (round 9): how a settings file's folder is watched; default Node's watcher
   * (../hooks/file-watch.ts). Tests give a fake.
   */
  watch?: WatchFolder;
}

/** dawg's version for `version`, when the host passes it (DAWG_VERSION); "0.0.0" otherwise. */
export function dawgVersion(env: NodeJS.ProcessEnv = process.env): string {
  return env.DAWG_VERSION?.trim() || "0.0.0";
}

/** Events after which the line may show something new. */
const TRIGGERS: ReadonlySet<string> = new Set([
  "message.finished",
  "compaction.finished",
  "session.updated",
  "turn.finished",
]);

export function startStatusLine(session: StatusLineSession): StatusLineRunner {
  let stop = () => {};
  const runner = new Runner({
    load: async () => {
      const setting = await readStatusLineSetting({
        // Settings come from the working directory's files, as the session's own do, with the
        // personal ones from the project (a worktree's main project).
        projectDir: session.cwd,
        localDir: session.projectDir,
        homeDir: session.homeDir,
      });
      const config = setting.active;
      if (config === null) return { config: null, allowed: false };
      // Consent for the very command about to run (./trust.ts), not the file read again.
      const allowed = await statusLineAllowed(
        session.trust,
        config.source,
        config.command,
        session.projectDir,
      );
      if (allowed) await session.prepare?.().catch(() => {});
      return { config, allowed };
    },
    input: () =>
      statusLineInput({
        ...session.state(),
        version: dawgVersion(),
      }),
    cwd: () => session.cwd,
    env: session.env,
    emit: session.emit,
    now: session.now,
  });
  /** Round 6: what the line was last told of the repository and pull request. */
  let pullRequestKey = "";
  stop = session.subscribe((event) => {
    if (event.event === "pullRequest.updated") {
      // Only a change to `pr` or `workspace.repo` runs the command again, not a check's progress.
      const status = (event.payload as { status?: Parameters<typeof prField>[0] }).status;
      const key = JSON.stringify([repoField(status), prField(status)]);
      if (key !== pullRequestKey) {
        pullRequestKey = key;
        runner.trigger();
      }
      return;
    }
    if (TRIGGERS.has(event.event)) runner.trigger();
  });
  // Round 9: as documented, a saved settings file runs the line at once ("Claude Code reloads
  // settings automatically and runs your script as soon as you save the file"): a new command
  // skips the debounce, any other change waits for it (the runner's `refresh`). The files are
  // the ones the setting is read from, each followed through its folder, never recursively, with
  // the hooks' file watcher.
  const watcher = new FileWatcher({
    onChange: () => void runner.refresh(),
    ...(session.watch === undefined ? {} : { watch: session.watch }),
  });
  watcher.setFixed(
    settingsFilePaths(session.cwd, session.homeDir, session.projectDir).map((file) => file.path),
  );
  const close = runner.close.bind(runner);
  runner.close = () => {
    stop();
    watcher.close();
    close();
  };
  void runner.runNow();
  return runner;
}
