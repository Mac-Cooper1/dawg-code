/**
 * Rule changes from a PermissionRequest hook's `updatedPermissions` (code.claude.com/docs/en/hooks,
 * "Permission update entries"): `addRules`, `replaceRules` and `removeRules`, each with a
 * `behavior` (the allow, ask or deny list) and a `destination`.
 *
 * Each destination is one level of the rules in force, and an entry changes only that level:
 *
 * - `session`: rules held in memory for this session.
 * - `localSettings`: the project's personal level. dawg's own `.dawg/settings.local.json` is
 *   written (the file "always allow" writes); Claude Code's `.claude/settings.local.json` is never
 *   written, so its rules are changed in memory, for this session only.
 * - `projectSettings` and `userSettings`: in memory, for this session only. dawg never writes
 *   Claude Code's files, and a hook does not edit a project's shared file or the person's own.
 *
 * So a removal never weakens a rule from Claude Code's files beyond the session; dawg has no
 * managed settings, and rules from the command line belong to no destination, so none of these
 * reach them. The session keeps its in-memory changes in a `RuleOverlay` and lays them over the
 * rules again whenever the settings files are read again, so they outlast a reload.
 */
import {
  editDawgSettingsFile,
  localSettingsPath,
  type PermissionRule,
  type SettingsFileRef,
} from "@dawg/compat";
import type { PermissionState } from "../contracts/permissions.ts";

export type RuleListName = "allow" | "ask" | "deny";
/** The levels a destination names, as `SettingsSource` names the files' levels. */
export type RuleLevel = "session" | "local" | "project" | "user";
type Rules = PermissionState["rules"];

export interface RuleEdit {
  op: "add" | "replace" | "remove";
  list: RuleListName;
  level: RuleLevel;
  /** Rules as written, `Tool` or `Tool(specifier)`. */
  rules: string[];
  /**
   * Set once the change was saved to dawg's personal file: in memory it then only has to reach
   * Claude Code's file of that level (and rules this session holds there); the file gives the rest.
   */
  claudeOnly: boolean;
}

const LEVELS: Readonly<Record<string, RuleLevel>> = {
  session: "session",
  localSettings: "local",
  projectSettings: "project",
  userSettings: "user",
};
const LISTS: readonly RuleListName[] = ["allow", "ask", "deny"];
const OPS: Readonly<Record<string, RuleEdit["op"]>> = {
  addRules: "add",
  replaceRules: "replace",
  removeRules: "remove",
};

/** Where a rule a hook adds in memory says it came from. */
const HELD: SettingsFileRef = { source: "session", origin: null, path: null };

/**
 * A rule entry as a rule: `{ toolName, ruleContent? }` is `Tool(content)`, or `Tool` without
 * content. Null when it does not name a tool.
 */
function ruleOf(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const { toolName, ruleContent } = value as Record<string, unknown>;
  if (typeof toolName !== "string" || toolName.trim() === "") return null;
  return typeof ruleContent === "string" && ruleContent !== ""
    ? `${toolName}(${ruleContent})`
    : toolName;
}

/**
 * An `addRules`, `replaceRules` or `removeRules` entry as an edit; null for other entries and for
 * one without a known behavior or destination. `replaceRules` may name no rules (it clears the
 * level); the others need at least one.
 */
export function ruleEditOf(entry: Record<string, unknown>): RuleEdit | null {
  const op = typeof entry.type === "string" ? OPS[entry.type] : undefined;
  const list = LISTS.find((l) => l === entry.behavior);
  const level = typeof entry.destination === "string" ? LEVELS[entry.destination] : undefined;
  if (op === undefined || list === undefined || level === undefined) return null;
  const rules = [
    ...new Set(
      (Array.isArray(entry.rules) ? entry.rules : []).flatMap((r) => {
        const rule = ruleOf(r);
        return rule === null ? [] : [rule];
      }),
    ),
  ];
  if (rules.length === 0 && op !== "replace") return null;
  return { op, list, level, rules, claudeOnly: false };
}

/** `Bash`, `Bash()` and `Bash(*)` are one rule: they all match the whole tool (documented). */
export function ruleKey(rule: string): string {
  const trimmed = rule.trim();
  const open = trimmed.indexOf("(");
  if (open > 0 && trimmed.endsWith(")")) {
    const content = trimmed.slice(open + 1, -1);
    if (content === "" || content === "*") return trimmed.slice(0, open);
  }
  return trimmed;
}

/** The session's changes to the rules from PermissionRequest hooks, kept to lay over a reload. */
export class RuleOverlay {
  /** The level each rule this session holds in memory belongs to. */
  readonly #held = new WeakMap<PermissionRule, RuleLevel>();
  readonly #edits: RuleEdit[] = [];

  /** The level a rule belongs to; null for rules no destination reaches (the command line's). */
  #levelOf(rule: PermissionRule): RuleLevel | null {
    const held = this.#held.get(rule);
    if (held !== undefined) return held;
    const source = rule.from.source;
    return source === "flags" ? null : source;
  }

  /** Whether `edit` reaches `rule`: same level, and Claude Code's file when the rest was saved. */
  #reaches(edit: RuleEdit, rule: PermissionRule): boolean {
    if (this.#levelOf(rule) !== edit.level) return false;
    return !edit.claudeOnly || rule.from.origin === "claude" || this.#held.has(rule);
  }

  /** `rules` with `edit` applied. Does not keep it: see `record`. */
  apply(rules: Rules, edit: RuleEdit): Rules {
    let list = rules[edit.list];
    if (edit.op === "replace" || edit.op === "remove") {
      const named = new Set(edit.rules.map(ruleKey));
      list = list.filter(
        (rule) =>
          !this.#reaches(edit, rule) || (edit.op === "remove" && !named.has(ruleKey(rule.rule))),
      );
    }
    if ((edit.op === "add" || edit.op === "replace") && !edit.claudeOnly) {
      const present = new Set(
        list.filter((rule) => this.#levelOf(rule) === edit.level).map((r) => ruleKey(r.rule)),
      );
      const added: PermissionRule[] = [];
      for (const rule of edit.rules) {
        if (present.has(ruleKey(rule))) continue;
        present.add(ruleKey(rule));
        const held: PermissionRule = { rule, from: HELD };
        this.#held.set(held, edit.level);
        added.push(held);
      }
      // A hook's rule outranks the files', as a rule added this session does.
      list = [...added, ...list];
    }
    return { ...rules, [edit.list]: list };
  }

  /** Keeps `edit`, to lay over the rules again after the settings are read again. */
  record(edit: RuleEdit): void {
    // An addition saved to the file needs nothing more: the file has it.
    if (edit.op === "add" && edit.claudeOnly) return;
    this.#edits.push(edit);
  }

  /** Every kept edit, in order, over rules freshly read from the settings files. */
  rebuild(rules: Rules): Rules {
    let out = rules;
    for (const edit of this.#edits) out = this.apply(out, edit);
    return out;
  }
}

/**
 * Saves an edit at `localSettings` to the project's personal dawg file, through the same queue as
 * "always allow". Throws a `SettingsWriteError` (or a file system error) when it cannot.
 */
export async function saveLocalEdit(projectDir: string, edit: RuleEdit): Promise<string> {
  const file = localSettingsPath(projectDir);
  await editDawgSettingsFile(file, (data) => {
    const permissions =
      typeof data.permissions === "object" &&
      data.permissions !== null &&
      !Array.isArray(data.permissions)
        ? (data.permissions as Record<string, unknown>)
        : {};
    const current = Array.isArray(permissions[edit.list])
      ? (permissions[edit.list] as unknown[]).filter((r): r is string => typeof r === "string")
      : [];
    let next: string[];
    if (edit.op === "replace") {
      next = [...edit.rules];
    } else if (edit.op === "remove") {
      const named = new Set(edit.rules.map(ruleKey));
      next = current.filter((rule) => !named.has(ruleKey(rule)));
    } else {
      const present = new Set(current.map(ruleKey));
      next = [...current, ...edit.rules.filter((rule) => !present.has(ruleKey(rule)))];
    }
    if (next.length === current.length && next.every((rule, i) => rule === current[i])) return;
    if (next.length === 0) delete permissions[edit.list];
    else permissions[edit.list] = next;
    data.permissions = permissions;
  });
  return file;
}
