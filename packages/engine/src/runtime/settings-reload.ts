/**
 * Open sessions pick up changes to the settings files from their next turn, so an edit made in
 * Settings → Permissions (or by hand) applies without reopening the session.
 *
 * At the start of each turn the session stats its settings files; only when one appeared,
 * disappeared or changed (modification time, size or inode) does it load them again. What is
 * live and what is not:
 *
 * - Permission rules (allow, ask, deny): live. Rules "always allow" added this session follow
 *   the file they were saved to, so removing one in Settings stops it; a rule that could not be
 *   saved stays for the rest of the session, as it was promised.
 * - `disableBypassPermissionsMode`: live. A session in bypassPermissions mode when it gets
 *   turned off drops to "default" and says so.
 * - `env`: live, for the commands and tools of the next turn.
 * - `additionalDirectories`: not live. They became part of the session's state, and of what the
 *   model was told, when it was created; `/add-dir` adds one to an open session.
 * - `defaultMode`: not live. It only chooses the mode a new session starts in.
 *
 * A file that was readable and now is not (half-saved, not JSON) would silently drop its rules,
 * deny rules included, so a reload that finds one keeps the settings the session had, says so
 * once, and tries again next turn.
 *
 * Added (Phase 4, round 4): ConfigChange hooks are asked before a reload applies (the session's
 * gate). A block keeps the settings in force; the change is asked about again, with every file
 * that still differs, only once the files change again. The session's own writes ("always
 * allow", a hook's rule change) apply without asking, as Claude Code applies the rules it saves.
 */
import { stat } from "node:fs/promises";
import {
  type LoadSettingsOptions,
  loadSettings,
  type Settings,
  type SettingsFileSpec,
  type SettingsProblem,
  settingsFilePaths,
} from "@dawg/compat";

/**
 * What the files look like on disk, as one string that changes whenever any of them does: each
 * file's modification time, size and inode (an atomic save replaces the inode), or "-" when it
 * is missing.
 */
export async function settingsStamp(paths: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (path) => {
      try {
        const info = await stat(path, { bigint: true });
        return `${info.mtimeNs}:${info.size}:${info.ino}`;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? "-" : `!${code ?? "error"}`;
      }
    }),
  );
  return parts.join("|");
}

/** Exactly the files `loadSettings(options)` reads, personal ones from `localDir` included. */
function sessionSettingsPaths(options: LoadSettingsOptions): string[] {
  return settingsFilePaths(options.projectDir, options.homeDir, options.localDir).map(
    (file) => file.path,
  );
}

/**
 * Loads the settings for a session together with the stamp of its files, taken first: a change
 * made while loading then shows as a difference at the next check, never as none.
 */
export async function loadSessionSettings(
  options: LoadSettingsOptions,
): Promise<{ settings: Settings; stamp: string }> {
  const paths = sessionSettingsPaths(options);
  const stamp = await settingsStamp(paths);
  const settings = await loadSettings(options);
  return { settings, stamp };
}

/** Problems that made a whole file unreadable (not one bad key), by path. */
function unreadable(settings: Settings): Map<string, SettingsProblem> {
  const out = new Map<string, SettingsProblem>();
  for (const problem of settings.problems) {
    if (problem.key === null && !out.has(problem.path)) out.set(problem.path, problem);
  }
  return out;
}

export type SettingsCheck =
  | { kind: "unchanged" }
  | { kind: "changed"; settings: Settings }
  /** A file became unreadable: keep the current settings. Reported once per state of the files. */
  | { kind: "unreadable"; problems: SettingsProblem[] }
  /** Added (Phase 4, round 4): a ConfigChange hook blocked the reload. Keep the current settings. */
  | { kind: "blocked" };

/** Added (Phase 4, round 4): a settings file that differs from the settings in force. */
export interface ChangedSettingsFile extends SettingsFileSpec {
  /** This session wrote it ("always allow", a hook's rule change), and nothing else since. */
  own: boolean;
}

/**
 * Added (Phase 4, round 4): asked before a reload applies, with the files that changed; false
 * keeps the settings in force (ConfigChange hooks).
 */
export type SettingsGate = (files: readonly ChangedSettingsFile[]) => Promise<boolean>;

/** Watches one session's settings files, checked at the start of each turn. */
export class SettingsReloader {
  readonly #options: LoadSettingsOptions;
  readonly #specs: readonly SettingsFileSpec[];
  readonly #paths: readonly string[];
  /** The stamp of the settings in force; null to load on the first check. */
  #stamp: string | null;
  /** The stamp of files found unreadable and already reported. */
  #reported: string | null = null;
  /** The stamp of files whose reload a gate refused: asked again only once they change. */
  #refused: string | null = null;
  /** Each file's stamp right after this session wrote it. */
  readonly #own = new Map<string, string>();

  constructor(options: LoadSettingsOptions, stamp: string | null) {
    this.#options = options;
    this.#specs = settingsFilePaths(options.projectDir, options.homeDir, options.localDir);
    this.#paths = this.#specs.map((file) => file.path);
    this.#stamp = stamp;
  }

  /**
   * Added (Phase 4, round 4): this session just wrote `path`. A change that is only that write is
   * passed to the gate as `own`. Never throws.
   */
  async noteOwnWrite(path: string): Promise<void> {
    if (!this.#paths.includes(path)) return;
    this.#own.set(path, await settingsStamp([path]).catch(() => ""));
  }

  /**
   * Never throws: a failure to look counts as no change. With a `gate`, a change that loaded
   * cleanly is applied only when the gate agrees; it is asked about every file that differs from
   * the settings in force, and asked again only once the files change again.
   */
  async check(current: Settings, gate?: SettingsGate): Promise<SettingsCheck> {
    try {
      const stamp = await settingsStamp(this.#paths);
      if (stamp === this.#stamp || stamp === this.#refused) return { kind: "unchanged" };
      const settings = await loadSettings(this.#options);
      const before = unreadable(current);
      const lost = [...unreadable(settings)].filter(([path]) => !before.has(path));
      if (lost.length > 0) {
        if (this.#reported === stamp) return { kind: "unchanged" };
        this.#reported = stamp;
        return { kind: "unreadable", problems: lost.map(([, problem]) => problem) };
      }
      if (gate !== undefined && this.#stamp !== null) {
        const now = stamp.split("|");
        const was = this.#stamp.split("|");
        const files = this.#specs.flatMap((spec, i): ChangedSettingsFile[] =>
          now[i] === was[i] ? [] : [{ ...spec, own: this.#own.get(spec.path) === now[i] }],
        );
        if (files.length > 0 && !(await gate(files))) {
          this.#refused = stamp;
          return { kind: "blocked" };
        }
      }
      this.#stamp = stamp;
      this.#reported = null;
      this.#refused = null;
      this.#own.clear();
      return { kind: "changed", settings };
    } catch {
      return { kind: "unchanged" };
    }
  }
}
