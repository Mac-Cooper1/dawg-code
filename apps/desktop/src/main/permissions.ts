/**
 * Settings → Permissions in main: reads every settings file that applies, one by one, and edits
 * dawg's own (`~/.dawg/settings.json`, `<project>/.dawg/settings.json` and
 * `settings.local.json`) through @dawg/compat. Claude Code's files are shown, never written.
 * Rules are checked with the engine's own parser, so what the page accepts is what sessions
 * apply. Open sessions pick a change up from their next turn: the engine looks at the files at
 * the start of each one.
 */
import { existsSync } from "node:fs";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import {
  dawgSettingsPath,
  type PermissionListName,
  readSettingsFiles,
  type SettingsFileState,
  type SettingsFilesState,
  type SettingsProblem,
  SettingsWriteError,
  settingsWriteProblem,
  updatePermissionSettings,
  updateSandboxSettings,
} from "@dawg/compat";
import type { z } from "zod";
import type {
  PermissionSettingsFile,
  PermissionSettingsState,
  PermissionsWriteInputSchema,
  SandboxSettingsSummary,
} from "../shared/bridge.ts";
import type { PermissionSettingsService } from "./ipc-handlers.ts";

export interface PermissionSettingsServiceOptions {
  /**
   * The person's home directory: the one the engine host is given as HOME (`homeDirFrom`), so
   * the page edits the files sessions read.
   */
  homeDir: string;
  /**
   * Round 8: opens a file in the app macOS opens it with (`shell.openPath`), for "Open settings
   * file" under auto mode's rules. Without it the page's button rejects.
   */
  openFile?: (file: string) => Promise<void>;
}

const LISTS: readonly PermissionListName[] = ["allow", "ask", "deny"];

const LIST_LABEL: Record<PermissionListName, string> = {
  allow: "Allow",
  ask: "Ask",
  deny: "Deny",
};

/** Where a rule being checked would come from; only its shape matters to the checks. */
const CHECKED = { source: "local", origin: "dawg", path: null } as const;

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The engine's rule checks, the same ones sessions apply. */
export type RuleChecks = Pick<
  typeof import("@dawg/engine"),
  "parseRuleText" | "validatePermissionRules"
>;

let ruleChecksLoad: Promise<RuleChecks> | null = null;

/**
 * Loaded on first use: a static import would put the whole engine in main's bundle, parsed at
 * every launch, for a page that is opened now and then. The engine host has it anyway.
 */
export function loadRuleChecks(): Promise<RuleChecks> {
  ruleChecksLoad ??= import("@dawg/engine");
  return ruleChecksLoad;
}

/**
 * Why a rule would be skipped in `list`, as a sentence, or null when sessions would apply it.
 * Warnings (a rule that matches more than it seems to) do not stop it; they show as problems.
 */
export function ruleError(
  checks: RuleChecks,
  rule: string,
  list: PermissionListName,
): string | null {
  const parsed = checks.parseRuleText(rule);
  if (!parsed.ok) return sentence(parsed.message);
  const rules = { allow: [], ask: [], deny: [], [list]: [{ rule, from: CHECKED }] };
  const error = checks
    .validatePermissionRules(rules)
    .find((problem) => problem.severity === "error");
  return error ? sentence(error.message) : null;
}

function describeProblem(problem: SettingsProblem): string {
  return sentence(problem.key === null ? problem.message : `${problem.key}: ${problem.message}`);
}

function toFile(checks: RuleChecks, file: SettingsFileState): PermissionSettingsFile {
  const problems = file.problems.map(describeProblem);
  // Rules that are skipped, or that do more than they seem to, as the engine sees them.
  const rules = Object.fromEntries(
    LISTS.map((list) => [list, file[list].map((rule) => ({ rule, from: CHECKED }))]),
  ) as Record<PermissionListName, { rule: string; from: typeof CHECKED }[]>;
  for (const problem of checks.validatePermissionRules(rules)) {
    problems.push(
      `${LIST_LABEL[problem.list]} rule ${problem.rule.rule}: ${sentence(problem.message)}`,
    );
  }
  const writable = file.origin === "dawg" && file.writable;
  // A file that does not parse already says so; anything else that stops a write is said here.
  if (
    file.origin === "dawg" &&
    !writable &&
    file.readOnlyReason !== null &&
    !file.problems.some((problem) => problem.key === null)
  ) {
    problems.push(sentence(file.readOnlyReason));
  }
  return {
    scope: file.source,
    origin: file.origin,
    path: file.path,
    exists: file.exists,
    writable,
    defaultMode: file.defaultMode,
    allow: [...file.allow],
    ask: [...file.ask],
    deny: [...file.deny],
    problems,
    sandbox:
      file.sandbox === null
        ? null
        : {
            enabled: file.sandbox.enabled,
            autoAllowBashIfSandboxed: file.sandbox.autoAllowBashIfSandboxed,
            allowUnsandboxedCommands: file.sandbox.allowUnsandboxedCommands,
            allowedDomains: [...file.sandbox.network.allowedDomains],
            excludedCommands: [...file.sandbox.excludedCommands],
          },
  };
}

/**
 * Whether the engine's sandbox can run here, as the engine host would find it: macOS with its
 * sandbox-exec. (The engine checks again when it starts the sandbox, and says so in the session.)
 */
export function sandboxAvailability(
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): Pick<SandboxSettingsSummary, "available" | "unavailableReason"> {
  if (platform !== "darwin") {
    return { available: false, unavailableReason: "The sandbox runs on macOS only in the app." };
  }
  if (!exists("/usr/bin/sandbox-exec")) {
    return {
      available: false,
      unavailableReason: "macOS's sandbox-exec is missing from /usr/bin.",
    };
  }
  return { available: true, unavailableReason: null };
}

function toState(checks: RuleChecks, state: SettingsFilesState): PermissionSettingsState {
  const sandbox = state.sandbox;
  return {
    projectDir: state.projectDir,
    files: state.files.map((file) => toFile(checks, file)),
    defaultMode: state.defaultMode ?? "default",
    bypassDisabled: state.bypassDisabled,
    sandbox: {
      enabled: sandbox.enabled,
      enabledBy: sandbox.enabledBy,
      autoAllowBashIfSandboxed: sandbox.autoAllowBashIfSandboxed,
      allowUnsandboxedCommands: sandbox.allowUnsandboxedCommands,
      allowedDomains: [...sandbox.network.allowedDomains],
      deniedDomains: [...sandbox.network.deniedDomains],
      excludedCommands: [...sandbox.excludedCommands],
      ...sandboxAvailability(),
    },
  };
}

/**
 * Round 8: "Open settings file" under auto mode's rules, which are edited by hand, as Claude
 * Code's docs have it. Only the person's own `~/.dawg/settings.json`, whose path main works out
 * itself: the window names nothing. A missing file is made as `{}` where compat's writer would
 * write it (never through a link into Claude Code's folder). Opening a file with the system can
 * start a program, so it must be a regular `.json` file once links are followed.
 */
export async function openUserSettings(
  homeDir: string,
  openFile: ((file: string) => Promise<void>) | undefined,
): Promise<void> {
  if (openFile === undefined) throw new Error("Files cannot be opened from here.");
  const file = dawgSettingsPath("user", { projectDir: null, homeDir });
  if (!existsSync(file)) {
    const problem = await settingsWriteProblem(file, { homeDir });
    if (problem !== null) throw new Error(problem);
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(file, "{}\n", { flag: "wx" });
    } catch (error) {
      // Made a moment ago by someone else: open theirs.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const real = await realpath(file);
  const info = await stat(real);
  if (!info.isFile() || extname(real).toLowerCase() !== ".json") {
    throw new Error(`${file} is not a JSON file, so it is not opened.`);
  }
  await openFile(file);
}

export function createPermissionSettingsService(
  options: PermissionSettingsServiceOptions,
): PermissionSettingsService {
  const { homeDir } = options;

  const read = async (projectDir: string | null): Promise<PermissionSettingsState> => {
    const [checks, state] = await Promise.all([
      loadRuleChecks(),
      readSettingsFiles({ projectDir, homeDir }),
    ]);
    return toState(checks, state);
  };

  const write = async (
    input: z.output<typeof PermissionsWriteInputSchema>,
  ): Promise<PermissionSettingsState> => {
    if (input.scope !== "user" && input.projectDir === null) {
      throw new Error("Choose a project to change its settings.");
    }
    if (input.defaultMode === "bypassPermissions" && input.scope !== "user") {
      throw new Error(
        "Only your own settings can start sessions in bypassPermissions mode; a project's settings cannot.",
      );
    }
    // Round 7: as documented, a project's settings cannot start sessions in auto mode either.
    if (input.defaultMode === "auto" && input.scope !== "user") {
      throw new Error(
        "Only your own settings can start sessions in auto mode; a project's settings cannot.",
      );
    }
    const projectDir = input.scope === "user" ? null : input.projectDir;
    const file = dawgSettingsPath(input.scope, { projectDir, homeDir });

    // New rules must be ones sessions apply. Rules already in the list are left as they are,
    // even ones that never worked (they show as problems), so one bad hand-written rule does
    // not stop every other edit to its list.
    const checks = await loadRuleChecks();
    const current = (await readSettingsFiles({ projectDir, homeDir })).files.find(
      (candidate) => candidate.path === file,
    );
    const lists: Partial<Record<PermissionListName, string[]>> = {};
    for (const list of LISTS) {
      const rules = input[list];
      if (rules === undefined) continue;
      const existing = new Set(current?.[list] ?? []);
      for (const rule of rules) {
        if (existing.has(rule)) continue;
        const error = ruleError(checks, rule, list);
        if (error !== null) throw new Error(`${rule}: ${error}`);
      }
      lists[list] = rules;
    }

    if (input.sandbox?.autoAllowBashIfSandboxed === true && input.scope === "project") {
      throw new Error(
        "Only your own settings can run sandboxed commands without asking; a project's shared settings cannot.",
      );
    }
    try {
      const permissions = input.defaultMode !== undefined || Object.keys(lists).length > 0;
      if (permissions || input.sandbox === undefined) {
        await updatePermissionSettings({
          file,
          homeDir,
          ...(input.defaultMode === undefined ? {} : { defaultMode: input.defaultMode }),
          ...lists,
        });
      }
      if (input.sandbox !== undefined) {
        await updateSandboxSettings({ file, ...input.sandbox, homeDir });
      }
    } catch (error) {
      // Its sentence is the whole story; the class name would only add noise in the notice.
      if (error instanceof SettingsWriteError) throw new Error(error.message);
      throw error;
    }
    return read(input.projectDir);
  };

  return {
    read,
    write,
    // A rule's own syntax, whichever list it goes to; the list's own checks run when it is added.
    checkRule: async (rule) => ruleError(await loadRuleChecks(), rule, "deny"),
    openUserSettings: () => openUserSettings(homeDir, options.openFile),
  };
}
