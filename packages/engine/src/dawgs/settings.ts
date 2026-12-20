/**
 * The settings of a dawg's sessions (Phase 6, milestone 3): the person's own files, with only the
 * ask and deny rules of the settings files in its home. The dawg could have written those files,
 * or a repository it cloned there, so whatever in them would loosen anything (allow rules, a mode,
 * folders, hosts, the sandbox, environment variables) is set aside, and said once, not silently.
 * The person's own sandbox settings only tighten: ./confinement.ts takes their deny lists and
 * leaves the rest.
 *
 * Hooks, skills, agents and MCP servers in the home are not settings: they wait for the person's
 * approval as any project's code does (../trust), and a dawg has no MCP server but those granted.
 */
import {
  mergeSettings,
  type PermissionRule,
  readSettingsFile,
  type Settings,
  type SettingsFlags,
  settingsFilePaths,
} from "@dawg/compat";
import { settingsStamp } from "../runtime/settings-reload.ts";
import { GRANTS } from "./words.ts";

export interface DawgSettings {
  settings: Settings;
  /** What the files' stamp was before they were read, as `loadSessionSettings` gives it. */
  stamp: string;
  /** What was set aside, as a sentence for the person; null when nothing was. */
  setAside: string | null;
}

/** The sandbox's settings that loosen it, as the person's files may write them. */
const LOOSENING_SANDBOX_KEYS = [
  ["filesystem.allowWrite", (s: Settings["sandbox"]) => (s?.filesystem.allowWrite.length ?? 0) > 0],
  ["filesystem.allowRead", (s: Settings["sandbox"]) => (s?.filesystem.allowRead.length ?? 0) > 0],
  [
    "network.allowedDomains",
    (s: Settings["sandbox"]) => (s?.network.allowedDomains.length ?? 0) > 0,
  ],
  ["excludedCommands", (s: Settings["sandbox"]) => (s?.excludedCommands.length ?? 0) > 0],
  [
    "allowUnsandboxedCommands",
    (s: Settings["sandbox"]) => s?.allowUnsandboxedCommands === true && s.enabled,
  ],
  ["network.allowLocalBinding", (s: Settings["sandbox"]) => s?.network.allowLocalBinding === true],
  [
    "network.allowUnixSockets",
    (s: Settings["sandbox"]) =>
      (s?.network.allowUnixSockets.length ?? 0) > 0 || s?.network.allowAllUnixSockets === true,
  ],
  [
    "network.allowMachLookup",
    (s: Settings["sandbox"]) => (s?.network.allowMachLookup.length ?? 0) > 0,
  ],
  [
    "enableWeaker…",
    (s: Settings["sandbox"]) =>
      s?.enableWeakerNestedSandbox === true || s?.enableWeakerNetworkIsolation === true,
  ],
  ["allowAppleEvents", (s: Settings["sandbox"]) => s?.allowAppleEvents === true],
  ["filesystem.disabled", (s: Settings["sandbox"]) => s?.filesystem.disabled === true],
] as const;

/**
 * Reads the settings of a dawg's session that works in `cwd` (its home, or a worktree in it).
 * `home` is its home, whose personal files are read as a project's are.
 */
export async function loadDawgSettings(input: {
  cwd: string;
  home: string;
  homeDir: string;
  flags?: SettingsFlags;
  /** The dawg's name, for the sentence. */
  name: string;
}): Promise<DawgSettings> {
  const specs = settingsFilePaths(input.cwd, input.homeDir, input.home);
  const stamp = await settingsStamp(specs.map((spec) => spec.path));
  const parsed = await Promise.all(specs.map((spec) => readSettingsFile(spec.path, spec.origin)));
  // Milestone 19: nor does whoever opens the session (a program's `allowedTools`, a flag) give the
  // dawg an allow rule: its rules are the person's own and its record's. What they deny holds.
  const { allowedTools = [], ...flags } = input.flags ?? {};
  const person = specs.flatMap((spec, i) => (spec.source === "user" ? [i] : []));
  const base = mergeSettings({
    projectDir: input.cwd,
    localDir: input.home,
    homeDir: input.homeDir,
    flags,
    specs: person.map((i) => specs[i] as (typeof specs)[number]),
    parsed: person.map((i) => parsed[i] as (typeof parsed)[number]),
  });
  const ask: PermissionRule[] = [...base.permissions.ask];
  const deny: PermissionRule[] = [...base.permissions.deny];
  const setAside: string[] = [];
  if (allowedTools.some((rule) => rule.trim() !== "")) setAside.push(GRANTS.toolsAllowed);
  specs.forEach((spec, i) => {
    const read = parsed[i];
    if (spec.source === "user" || read === undefined || !read.exists) return;
    const from = { source: spec.source, origin: spec.origin, path: spec.path };
    for (const rule of read.ask) if (!ask.some((r) => r.rule === rule)) ask.push({ rule, from });
    for (const rule of read.deny) if (!deny.some((r) => r.rule === rule)) deny.push({ rule, from });
    if (read.allow.length > 0) setAside.push(GRANTS.homeAllowRules(spec.path));
    const keys = [
      read.defaultMode !== null && "permissions.defaultMode",
      read.additionalDirectories.length > 0 && "permissions.additionalDirectories",
      Object.keys(read.env).length > 0 && "env",
      read.sandbox !== null && "sandbox",
    ].filter((key): key is string => typeof key === "string");
    if (keys.length > 0) setAside.push(GRANTS.homeSetting(spec.path, keys));
  });
  const loosening = LOOSENING_SANDBOX_KEYS.filter(([, holds]) => holds(base.sandbox)).map(
    ([key]) => key,
  );
  if (loosening.length > 0) setAside.push(GRANTS.yourSandbox(loosening));
  if (base.permissions.additionalDirectories.length > 0) setAside.push(GRANTS.yourFolders);
  const settings: Settings = {
    ...base,
    permissions: {
      ...base.permissions,
      ask,
      deny,
      // A dawg's mode is its record's, and its folders are its grants.
      defaultMode: null,
      additionalDirectories: [],
    },
    // Every file looked at, the home's included, for what reads them again (workflows' switch).
    files: specs.map((spec, i) => ({
      ...spec,
      exists: parsed[i]?.exists ?? false,
      ignoredKeys: parsed[i]?.ignoredKeys ?? [],
    })),
    problems: [
      ...base.problems,
      ...specs.flatMap((spec, i) => (spec.source === "user" ? [] : (parsed[i]?.problems ?? []))),
    ],
  };
  delete settings.permissions.projectDirectories;
  // On for every dawg: its confinement fills in the rest at each command.
  if (settings.sandbox !== undefined) {
    settings.sandbox = { ...settings.sandbox, enabled: true, failIfUnavailable: true };
  }
  return {
    settings,
    stamp,
    setAside: setAside.length === 0 ? null : GRANTS.setAside(input.name, setAside),
  };
}
