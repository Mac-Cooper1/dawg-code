/**
 * Allow rules auto mode sets aside while it is on (code.claude.com/docs/en/permission-modes,
 * "auto": entering auto mode drops broad allow rules, and `autoMode.classifyAllShell` suspends
 * every shell allow rule). A rule set aside is not deleted: the next decision in another mode
 * reads the rules as they are, so leaving auto mode brings it back.
 *
 * A rule is broad when it lets a command run whatever it then does, so a classifier that never
 * sees the command could not have judged it:
 * - every command: `Bash`, `Bash(*)`, a rule that starts with a wildcard (`Bash(* --version)`);
 * - a wildcard in the program's own name or path (`Bash(python*)`, `Bash($HOME/bin/*)`);
 * - an interpreter or a wrapper with a wildcard anywhere (`Bash(node *)`, `Bash(timeout *)`),
 *   since its arguments are a program of their own;
 * - a package manager or task runner's way to run scripts (`Bash(npm run *)`, `Bash(make *)`);
 * - a powerful program followed by nothing but a wildcard (`Bash(git *)`, `Bash(curl *)`): dawg
 *   adds this, since one rule then covers its most destructive uses too;
 * - `Agent` and `Monitor` allow rules, as documented, and a tool-name glob that covers Bash,
 *   Agent or Monitor (`*`).
 * Narrow rules (`Bash(npm test)`, `Bash(git status *)`) stay, unless a project's own settings
 * file holds them (review, round 7: `isProjectRule`).
 */
import type { PermissionRule, PermissionSettings, SettingsFileRef } from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import { parseRuleText } from "../rules.ts";

/** Programs that run another program given as their arguments. */
const INTERPRETERS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "python",
  "python2",
  "python3",
  "pypy",
  "pypy3",
  "node",
  "nodejs",
  "deno",
  "bun",
  "ruby",
  "perl",
  "php",
  "lua",
  "luajit",
  "Rscript",
  "osascript",
  "pwsh",
  "powershell",
  "java",
  "jshell",
  "groovy",
  "scala",
  "kotlin",
  "swift",
  "tclsh",
  "awk",
  "gawk",
  "eval",
  "exec",
  "source",
  ".",
  "npx",
  "bunx",
  "pnpx",
  "uvx",
  "pipx",
]);

/** Programs that run the command that follows them. */
const WRAPPERS: ReadonlySet<string> = new Set([
  "timeout",
  "gtimeout",
  "env",
  "sudo",
  "doas",
  "nice",
  "renice",
  "nohup",
  "time",
  "watch",
  "xargs",
  "command",
  "builtin",
  "stdbuf",
  "ionice",
  "chronic",
  "setsid",
  "caffeinate",
  "unbuffer",
  "script",
  "flock",
  "parallel",
  "entr",
]);

/** Package managers and task runners whose subcommands run the project's scripts. */
const SCRIPT_RUNNERS: Readonly<Record<string, readonly string[] | "any">> = {
  npm: ["run", "run-script", "exec", "x", "start", "test", "t"],
  pnpm: ["run", "exec", "dlx", "x"],
  yarn: ["run", "exec", "dlx", "node"],
  bun: ["run", "x", "exec"],
  uv: ["run", "tool"],
  poetry: ["run"],
  pipenv: ["run"],
  pdm: ["run"],
  hatch: ["run"],
  cargo: ["run", "xtask"],
  go: ["run", "generate"],
  dotnet: ["run"],
  mix: ["run"],
  composer: ["run", "run-script", "exec"],
  make: "any",
  gmake: "any",
  just: "any",
  rake: "any",
  task: "any",
  nx: "any",
  turbo: "any",
  gradle: "any",
  gradlew: "any",
  mvn: "any",
};

/** Programs that can do almost anything with the right arguments. */
const POWERFUL: ReadonlySet<string> = new Set([
  "git",
  "gh",
  "glab",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "aws",
  "gcloud",
  "gsutil",
  "az",
  "terraform",
  "tofu",
  "pulumi",
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "rm",
  "rmdir",
  "mv",
  "cp",
  "dd",
  "find",
  "sed",
  "chmod",
  "chown",
  "ln",
  "tee",
  "npm",
  "pnpm",
  "yarn",
  "pip",
  "pip3",
  "brew",
  "apt",
  "apt-get",
  "kill",
  "pkill",
  "killall",
  "launchctl",
  "systemctl",
  "crontab",
  "security",
  "defaults",
  "open",
]);

/** The tool names whose allow rules auto mode sets aside whole. */
const WHOLE_TOOLS: readonly string[] = ["Agent", "Monitor"];

/** Words of a rule's command pattern, the legacy `prefix:*` form read as `prefix *`. */
function words(specifier: string): string[] {
  const text = specifier.trim().replace(/:\*$/, " *");
  return text.split(/\s+/).filter((w) => w !== "");
}

/** The program a word names: `/usr/bin/python3` is `python3`. */
function programName(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

/**
 * Whether a shell allow rule's pattern lets through commands no one could foresee from it. The
 * pattern as written, without the tool name: `npm run *` for `Bash(npm run *)`.
 */
export function isBroadCommandPattern(specifier: string): boolean {
  const w = words(specifier);
  const first = w[0];
  if (first === undefined) return true;
  if (first.startsWith("*")) return true;
  if (first.includes("*") || first.includes("?") || first.includes("[")) return true;
  const hasWildcard = w.some((x) => x.includes("*"));
  if (!hasWildcard) return false;
  const program = programName(first);
  // Variables and paths: the program is whatever they lead to when the command runs.
  if (first.includes("$") || first.includes("`")) return true;
  if (INTERPRETERS.has(program) || WRAPPERS.has(program)) return true;
  const runner = SCRIPT_RUNNERS[program];
  if (runner === "any") return true;
  const second = w[1];
  if (runner !== undefined && second !== undefined) {
    if (second.startsWith("*") || runner.includes(second)) return true;
  }
  // `git *`, `curl *`: the program followed by nothing but wildcards.
  if (POWERFUL.has(program) && w.slice(1).every((x) => /^\*+$/.test(x))) return true;
  return false;
}

function globMatches(glob: string, name: string): boolean {
  const body = glob
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`).test(name);
}

/**
 * Why auto mode sets an allow rule aside, or null when it keeps it. `classifyAllShell` sets
 * every shell rule aside.
 */
export function autoModeSetsAside(
  rule: string,
  options: { classifyAllShell: boolean },
): string | null {
  const parsed = parseRuleText(rule);
  if (!parsed.ok) return null;
  const { toolName, specifier } = parsed.rule;
  if (toolName.includes("*")) {
    const covered = ["Bash", ...WHOLE_TOOLS].filter((name) => globMatches(toolName, name));
    return covered.length > 0 ? `it covers ${covered.join(", ")}` : null;
  }
  if (WHOLE_TOOLS.includes(toolName)) return `auto mode judges every ${toolName} call`;
  if (toolName !== "Bash") return null;
  if (options.classifyAllShell) return "autoMode.classifyAllShell is on";
  if (specifier === null) return "it allows every command";
  return isBroadCommandPattern(specifier) ? "it allows commands no one could foresee" : null;
}

/** Rules a skill or agent grants while it runs, when it is the person's own (or dawg's). */
const SESSION_GRANT: SettingsFileRef = { source: "session", origin: null, path: null };

/**
 * Round 9, and its review: where the rules a skill's `allowed-tools` or an agent's `tools` grant
 * come from. One defined in the project (its shared or personal folders, or a folder inside it)
 * is the project's: in auto mode its grants do not let a call skip the check, as a project's allow
 * rules do not. The person's own, their plugins' and dawg's built-ins keep granting as the
 * session does.
 */
export function grantedFrom(
  source: CompatSource | null,
  by: { skill: string } | { agent: string },
): SettingsFileRef {
  const scope = source?.scope;
  if (source == null || (scope !== "project" && scope !== "local" && scope !== "nested")) {
    return SESSION_GRANT;
  }
  return {
    source: scope === "local" ? "local" : "project",
    origin: source.origin,
    path: source.path,
    ...by,
  };
}

/**
 * Added in review (round 7): whether a rule comes from a settings file inside the project, shared
 * or personal, `.claude` or `.dawg`. A cloned repository writes those, so in auto mode its allow
 * rules never let a call skip the check: the call goes to the check, which may still allow it.
 * The person's own files, the command line and rules granted in the session keep working.
 *
 * Round 9: the `allowed-tools` of a project's skill are granted from the skill's file, inside the
 * project, so they are a project's rules too (../../skills/session-skills.ts). A rule the
 * person's own file has as well (`ownCopy`) is theirs. Round 9 review: an agent's `tools` too
 * (`grantedFrom`).
 */
export function isProjectRule(rule: PermissionRule): boolean {
  if (rule.ownCopy !== undefined) return false;
  return rule.from.source === "project" || rule.from.source === "local";
}

/**
 * The rules a decision in auto mode is made by: the allow rules auto mode keeps, and the rest.
 * `keepProjectRules` keeps a project's allow rules (the broad ones still go), to tell whether one
 * would have allowed a call the check now judges.
 */
export function autoModeRules(
  rules: Pick<PermissionSettings, "allow" | "ask" | "deny">,
  options: { classifyAllShell: boolean; keepProjectRules?: boolean },
): Pick<PermissionSettings, "allow" | "ask" | "deny"> {
  const allow: PermissionRule[] = rules.allow.filter(
    (r) =>
      (options.keepProjectRules === true || !isProjectRule(r)) &&
      autoModeSetsAside(r.rule, options) === null,
  );
  return allow.length === rules.allow.length ? rules : { ...rules, allow };
}
