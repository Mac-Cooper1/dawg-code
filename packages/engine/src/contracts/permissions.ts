/**
 * The seam between tools, the permission engine and the turn loop.
 * See docs/specs/phase-2-engine-core.md, "Permissions".
 */
import type { PermissionRule, PermissionSettings } from "@dawg/compat";
import type { PermissionMode, WorkflowPlan } from "@dawg/protocol";

/**
 * What one tool call would do, in the terms the permission engine judges. A tool reports this
 * from its input; the engine never looks inside tool inputs itself.
 */
export type PermissionSubject =
  /** Nothing to judge: the call touches neither files nor processes (the task list, a question). */
  | { kind: "none" }
  /** Reads these files or directories. Absolute paths. */
  | { kind: "read"; paths: string[] }
  /** Creates or changes these files. Absolute paths. */
  | { kind: "edit"; paths: string[] }
  /**
   * Runs this shell command line. `cwd` is the directory the shell is in when the command starts
   * (absolute); it differs from the session's working directory after an earlier `cd`. When it is
   * absent the session's working directory is assumed.
   */
  | {
      kind: "command";
      command: string;
      cwd?: string;
      /** Added (Phase 4, sandbox): where the command runs while the sandbox is on; absent when off. */
      sandbox?: CommandSandboxPlan;
    }
  /**
   * Anything else. Rules match on the tool's name and, when there is one, on the specifier text
   * (the part inside the brackets of `Tool(specifier)`).
   */
  | {
      kind: "other";
      specifier: string | null;
      /** Added (Phase 5, round 7): a Workflow call's plan, which a prompt for it shows whole. */
      workflow?: WorkflowPlan;
      /**
       * Added in review (round 7): a file of the project's whose code the call would run (a
       * Workflow `scriptPath`). Only a deny rule decides before it: no allow rule or mode skips
       * showing it to the person.
       */
      projectCode?: string;
      /**
       * Added in review (round 8): a call the person allows one at a time (a durable scheduled
       * prompt, which tells them one exists). The request offers no "always", an "always" answer
       * counts as once, and allow rules from a project's own settings files do not apply.
       */
      onceOnly?: boolean;
      /**
       * Added (Phase 6, milestone 3): an MCP tool its server marks read-only. Once text from
       * outside is in a dawg's turn, allow rules stop covering the others (`PermissionConfinement`).
       */
      readOnly?: boolean;
    };

/**
 * Added (Phase 4, sandbox): where a shell command runs while the sandbox is on.
 *
 * - inside: in the sandbox. With `autoAllow` (`sandbox.autoAllowBashIfSandboxed`) the engine
 *   allows it where only the mode would have asked, outside plan mode, since the sandbox confines
 *   what it can write and reach. Deny rules, ask rules that name commands, critical removals,
 *   protected paths and commands that cannot be analysed still decide as usual; a bare `Bash` ask
 *   rule does not.
 *   Round 9: `autoAllowFromProject` names the file inside the project that turned `autoAllow` on
 *   when none of the person's own did; in auto mode it then does not let a command skip the check.
 * - outside: without the sandbox, for the reason given; judged like any command. A retry outside
 *   is never allowed just for being read-only: the sandbox may be what kept it from reading.
 */
export type CommandSandboxPlan =
  | { run: "inside"; autoAllow: boolean; autoAllowFromProject?: string }
  | { run: "outside"; why: "excluded" | "retry" | "unavailable" };

export interface PermissionQuery {
  toolName: string;
  subject: PermissionSubject;
}

/** Everything a decision depends on. The engine holds no state of its own. */
export interface PermissionState {
  mode: PermissionMode;
  rules: Pick<PermissionSettings, "allow" | "ask" | "deny">;
  /** The session's primary working directory (absolute). */
  cwd: string;
  /** `cwd` plus any added directories (absolute). */
  workingDirectories: readonly string[];
  homeDir: string;
  /**
   * Folders the engine keeps memory in for this session (absolute): the project's memory folder,
   * a subagent's memory scope. The file tools read and change files inside them without asking,
   * in every mode but plan; deny rules and ask rules still apply, and so do protected names
   * inside them (`.git`, `.dawg`...). Shell commands get nothing from them. Absent: none.
   */
  memoryDirectories?: readonly string[];
  /**
   * Added (Phase 5, round 7): auto mode's settings that bear on the decision itself. Absent: the
   * defaults (broad shell allow rules are set aside, narrow ones kept).
   */
  autoMode?: { classifyAllShell: boolean };
  /**
   * Added in review (Phase 5, round 7): working directories that only a project's own settings
   * files added (`permissions.additionalDirectories` in `.claude/` or `.dawg/`, shared or
   * personal), not the person (flags, `/add-dir`, their own settings). In auto mode the files
   * there are read and changed only after auto mode's check, never on the strength of being a
   * working directory. Absent: none.
   */
  projectDirectories?: readonly string[];
  /**
   * Added in review (round 7): folders of the session's own output the file tools read without
   * asking: its saved tool output (background commands' output files) and its workflow runs'
   * results. Never changed without asking; deny and ask rules still apply. Absent: none.
   */
  readableDirectories?: readonly string[];
  /**
   * Added (Phase 6): folders of the session's own in a protected place, inside which only the
   * names below the folder count as protected (`.git`, `.dawg`...), as in a worktree: a chat's
   * dawg's home, in the data root. Never a folder that is a link. Absent: none.
   */
  ownDirectories?: readonly string[];
  /**
   * Added (Phase 6, milestone 1): the data root (`~/.dawg`, or wherever `DAWG_HOME` puts it). The
   * dawgs' records under it are protected paths (../permissions/dawgs.ts). Absent: none are.
   */
  dataRoot?: string;
  /**
   * Added (Phase 6, milestone 3): the session is a dawg's, or one of its subagents', and confined to
   * its folders (../dawgs/confinement.ts, ../permissions/confined.ts). Absent: a coding session,
   * judged as before.
   */
  confinement?: PermissionConfinement;
}

/**
 * Added (Phase 6, milestone 3): what confines a dawg's session. Every path absolute. Its home and
 * granted folders for writing are also its working directories (`workingDirectories`), and its
 * memory its memory directory (`memoryDirectories`).
 */
export interface PermissionConfinement {
  /** Its own folders: the file tools change files there without asking, as in its memory. */
  own: readonly string[];
  /** Folders it reads without asking beside its own: granted folders, its session's output. */
  readable: readonly string[];
  /**
   * Refused to read and write in every mode, whatever a rule or an answer says: the data root, but
   * for the folders in `open`. Compared without regard to case or how a name is spelled.
   */
  closed: readonly string[];
  /** Inside `closed`, its own: its home, its memory, its session's own folders. */
  open: readonly string[];
  /** Inside `open`, what it reads and never changes: its work log, which dawg-code keeps. */
  sealed?: readonly string[];
  /** Text from outside (a web page, a search result, an MCP result) entered the turn. */
  outsideText: boolean;
  /** It may reach hosts. With outside text, a command that does more than read then asks. */
  reachesHosts: boolean;
}

/**
 * Added in review (Phase 5, round 7): why a classifiable call needs auto mode's check, and where
 * the paths it names really lead, for the check to read and the permission card to show.
 */
export interface AutoModeCallContext {
  /**
   * A sentence fragment in lower case: "it reads outside the working directories". dawg's own
   * words; round 9 review: never a name a project's files gave (those are in `projectWrote`),
   * and at most `AUTO_WHY_MAX_CHARS` characters.
   */
  why: string;
  /** Paths the call names that lead elsewhere through links, with where each really leads. */
  links: { path: string; real: string }[];
  /**
   * Round 9 review: the names `why` refers to that a project's own files gave: the skill, the
   * rule, the file, the folder. Written by the project, so the check reads them as data.
   */
  projectWrote?: ProjectNames;
}

/** Round 9 review: names from a project's own files, which only the project vouches for. */
export interface ProjectNames {
  /** A project skill's name, whose `allowed-tools` would have allowed the call. */
  skill?: string;
  /** A project agent's name, whose `tools` would have allowed the call. */
  agent?: string;
  /** The project's rule that would have allowed it, as written. */
  rule?: string;
  /** The project's file that holds that rule, or turns the setting on. */
  file?: string;
  /** A folder only the project's own settings made a working directory. */
  folder?: string;
}

export type PermissionReason =
  /** A rule matched. */
  | { type: "rule"; list: "allow" | "ask" | "deny"; rule: PermissionRule }
  /** No rule matched; the mode's default applied. */
  | { type: "mode"; mode: PermissionMode }
  /** A path that is always asked about, whatever the rules say. */
  | {
      type: "protected";
      path: string;
      /** credentials and startup: added in review (round 7). dawgs: Phase 6, a dawg's record. */
      why: "git" | "settings" | "credentials" | "startup" | "dawgs" | "outside_working_directories";
    }
  /**
   * Added (Phase 6, review): the command runs `dawg dawgs` to make, change or delete a dawg, which
   * only the person approves, every time.
   */
  | { type: "dawgs_command" }
  /** One part of a compound shell command decided the outcome. */
  | { type: "command_part"; part: string; reason: PermissionReason }
  /** The command could not be parsed safely, so it is treated with suspicion. */
  | { type: "unparseable_command"; detail: string }
  /**
   * The command removes or moves something that must never go without a person seeing it: the
   * filesystem root, a home directory, a working directory itself, or a computed path removed
   * recursively. `path` is null when the target is computed.
   */
  | { type: "critical_removal"; path: string | null }
  /** The permission check itself failed. The safe outcome (ask or deny) was chosen. */
  | { type: "internal_error" }
  /** The call needs no permission. */
  | { type: "not_needed" }
  /** Added (Phase 4, sandbox): it runs in the sandbox, whose settings allow that without asking. */
  | { type: "sandbox" }
  /** Added in review (round 7): it runs code from this project file (`projectCode`). */
  | { type: "project_code"; path: string }
  /**
   * Added (Phase 6, milestone 3): a dawg's confinement decided. `refused`: the path is in the data
   * root and not its own, which nothing opens. `outside`: it reads outside its own and granted
   * folders, which only the person's yes allows, in every mode that asks.
   */
  | { type: "confined"; path: string; why: "refused" | "outside" | "sealed" }
  /**
   * Added (Phase 6, milestone 3): text from outside entered a dawg's turn, so no allow rule covers a
   * command that does more than read while it can reach a host, nor an MCP tool not marked
   * read-only. Auto mode's check may still answer, told so.
   */
  | { type: "outside_text" };

export type PermissionDecision =
  | { behavior: "allow"; reason: PermissionReason }
  | {
      behavior: "ask";
      reason: PermissionReason;
      /** Rules that "allow always" would save, in `Tool(specifier)` form. May be empty. */
      suggestions: string[];
      /**
       * Added (Phase 5, round 7): in auto mode, true when nothing but the mode asks, so auto
       * mode's classifier may answer in the person's place. Never set for an ask rule, a
       * protected path, a write outside the working directories, a critical removal, a command
       * that cannot be analysed, a command outside the sandbox or a failed check: those always
       * come to the person.
       */
      classifiable?: boolean;
      /** Added in review (round 7): with `classifiable`, what the check is told about why. */
      autoContext?: AutoModeCallContext;
    }
  | {
      behavior: "deny";
      reason: PermissionReason;
      /** Given to the model as the tool result. */
      message: string;
    };

export interface PermissionEngine {
  decide(query: PermissionQuery, state: PermissionState): PermissionDecision;
}
