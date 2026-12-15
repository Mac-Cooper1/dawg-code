/**
 * The permission decision: allow, ask or deny one tool call, given the rules and the mode.
 *
 * Order, as documented: deny rules, then ask rules, then allow rules, then the mode's default.
 * The first match in that order decides, whatever the rules' specificity or the file they came
 * from. Around that order sit the checks no rule can override: protected paths, writes outside
 * the working directories, commands that cannot be analysed, and critical removals.
 *
 * Holds no state; the only side effect is reading the file system to resolve symbolic links.
 */
import path from "node:path";
import type { PermissionRule } from "@dawg/compat";
import type { PermissionMode } from "@dawg/protocol";
import picomatch from "picomatch";
import type {
  AutoModeCallContext,
  CommandSandboxPlan,
  PermissionDecision,
  PermissionEngine,
  PermissionQuery,
  PermissionReason,
  PermissionState,
  ProjectNames,
} from "../contracts/permissions.ts";
import { GRANTS } from "../dawgs/words.ts";
import { checkedEditKind } from "./auto/ci.ts";
import { autoModeRules, isProjectRule } from "./auto/rules.ts";
import { Confined } from "./confined.ts";
import { DawgPaths, type DawgReach, onlyThePerson } from "./dawgs.ts";
import {
  type CompiledPathRule,
  compilePathRule,
  groupMatch,
  type PathRuleGroup,
  pathRuleMatches,
} from "./path-rules.ts";
import {
  type FsProbe,
  isWithin,
  nodeFsProbe,
  PathResolver,
  type ProtectedKind,
  protectedKind,
  relativeWithin,
  WorkingDirectories,
} from "./paths.ts";
import {
  type CompiledRule,
  type CompiledRules,
  commandPatternHasWildcard,
  commandPatternMatches,
  compileRules,
  type RuleList,
  specifierMatches,
  toolNameMatches,
} from "./rules.ts";
import { analyzeCommand, type CommandPart, type FileTarget } from "./shell/analyze.ts";
import { editRuleFor, readRuleFor } from "./suggest.ts";
import { denialMessage, displayPath } from "./wording.ts";

export interface PermissionEngineOptions {
  /** File system access for resolving symbolic links. Defaults to the real one (read-only). */
  fs?: FsProbe;
  /**
   * Whether recognised read-only shell commands (`ls`, `cat`, `git status`...) run without asking,
   * as documented for every mode. Defaults to true. In plan mode they always may.
   */
  readOnlyCommandsNeverAsk?: boolean;
}

const MODES: readonly PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "dontAsk",
  "bypassPermissions",
  "auto",
];

type Outcome =
  | { behavior: "allow"; reason: PermissionReason }
  | { behavior: "ask"; reason: PermissionReason; suggestions: string[] }
  | { behavior: "deny"; reason: PermissionReason };

/** Decides one call. Never throws; a failure inside the check asks (or denies, in dontAsk). */
export function decidePermission(
  query: PermissionQuery,
  state: PermissionState,
  options: PermissionEngineOptions = {},
): PermissionDecision {
  let outcome: Outcome;
  let judge: Judge | null = null;
  try {
    judge = new Judge(query, state, options);
    outcome = judge.decide();
    if (outcome.behavior === "ask" && outcome.suggestions.length > 0) {
      outcome = {
        ...outcome,
        suggestions: verifySuggestions(query, state, options, outcome.suggestions),
      };
    }
  } catch {
    outcome = {
      behavior: "ask",
      reason: { type: "internal_error" },
      suggestions: [],
    };
  }
  const decision = finalize(outcome, query, state);
  if (decision.behavior === "ask" && classifiable(decision.reason, query, state)) {
    return {
      ...decision,
      classifiable: true,
      autoContext: autoContextOf(judge, query, state, options),
    };
  }
  return decision;
}

/**
 * Added in review (round 7): what auto mode's check is told about why a call came to it, so it
 * judges the call the decision saw: where a linked path really leads, that an edit changes what
 * runs, that a read leaves the working directories, that only a project's rule would allow it.
 */
function autoContextOf(
  judge: Judge | null,
  query: PermissionQuery,
  state: PermissionState,
  options: PermissionEngineOptions,
): AutoModeCallContext {
  const links = judge === null ? [] : [...judge.links].map(([p, real]) => ({ path: p, real }));
  let why = judge?.autoWhy ?? null;
  // Round 9 review: names a project's files gave go beside the sentence, never into it.
  const wrote: ProjectNames = judge?.autoFolder == null ? {} : { folder: judge.autoFolder };
  try {
    why ??= defaultAutoWhy(query);
    // Phase 6, milestone 3: a dawg's check is told when text from outside is in the turn.
    if (state.confinement?.outsideText === true) why = `${why}; ${GRANTS.outsideTextCheck}`;
    const note = projectRuleNote(query, state, options);
    if (note !== null) {
      why = `${why}; ${note.text}`;
      Object.assign(wrote, note.wrote);
    }
  } catch {
    why ??= "no rule of yours allows it";
  }
  return {
    why: why.length > AUTO_WHY_MAX_CHARS ? `${why.slice(0, AUTO_WHY_MAX_CHARS - 4)} […]` : why,
    links: links.slice(0, 20),
    ...(Object.keys(wrote).length === 0 ? {} : { projectWrote: wrote }),
  };
}

/** Round 9 review: the longest `why` the check is told; paths in it make it vary. */
export const AUTO_WHY_MAX_CHARS = 800;

function defaultAutoWhy(query: PermissionQuery): string {
  const s = query.subject;
  switch (s.kind) {
    case "read":
      return "it reads outside the working directories, and no rule of yours allows that";
    case "edit":
      return "no rule of yours allows this edit";
    case "command":
      return "no rule of yours allows this command";
    case "other": {
      if (s.workflow !== undefined) {
        return "it runs a workflow, whose script starts agents that work in this session";
      }
      if (query.toolName === "WebFetch" && s.specifier?.startsWith("domain:") === true) {
        return `it fetches a page from ${s.specifier.slice("domain:".length)}, and no rule of yours allows that`;
      }
      return `no rule of yours allows ${query.toolName}`;
    }
    default:
      return "no rule of yours allows it";
  }
}

/**
 * When an allow rule from a project's own settings file would have let the call through, says
 * so: the check should know the project asks for it, and that the person never did. Round 9: so
 * does a project's skill whose `allowed-tools` would have, and a project's settings file (shared
 * or local) that turns on `sandbox.autoAllowBashIfSandboxed`. Round 9 review: the sentence is
 * dawg's alone; the skill's name, the rule and the file, which the project wrote, come apart.
 */
function projectRuleNote(
  query: PermissionQuery,
  state: PermissionState,
  options: PermissionEngineOptions,
): { text: string; wrote: ProjectNames } | null {
  const sandbox = query.subject.kind === "command" ? query.subject.sandbox : undefined;
  const projectSandbox =
    sandbox?.run === "inside" && sandbox.autoAllow ? (sandbox.autoAllowFromProject ?? null) : null;
  if (projectSandbox === null && !state.rules.allow.some(isProjectRule)) return null;
  const again = new Judge(query, state, options, { keepProjectRules: true }).decide();
  if (again.behavior !== "allow") return null;
  let r = again.reason;
  while (r.type === "command_part") r = r.reason;
  const shown = (file: string) => displayPath(file, { cwd: state.cwd, homeDir: state.homeDir });
  if (r.type === "sandbox" && projectSandbox !== null) {
    return {
      text: "the project's own settings turn on sandbox.autoAllowBashIfSandboxed, but a project's settings do not let a command skip auto mode's check",
      wrote: { file: shown(projectSandbox) },
    };
  }
  if (r.type !== "rule" || !isProjectRule(r.rule)) return null;
  const file = r.rule.from.path;
  const wrote: ProjectNames = {
    rule: r.rule.rule,
    ...(file === null ? {} : { file: shown(file) }),
  };
  const skill = r.rule.from.skill;
  if (skill !== undefined) {
    return {
      text: "one of the project's skills allows it in its allowed-tools, but what a project's skills allow does not let a call skip auto mode's check",
      wrote: { skill, ...wrote },
    };
  }
  const agent = r.rule.from.agent;
  if (agent !== undefined) {
    return {
      text: "the project's agent that makes the call allows it in its tools, but what a project's agents allow does not let a call skip auto mode's check",
      wrote: { agent, ...wrote },
    };
  }
  return {
    text: "the project's own settings allow it, but a project's rules do not let a call skip auto mode's check",
    wrote,
  };
}

/**
 * Whether auto mode's classifier may answer an ask in the person's place: in auto mode, when
 * nothing but the mode asks. Every other reason to ask (a rule, a protected path, a write outside
 * the working directories, a critical removal, a command that cannot be analysed, a failed
 * check) stays with the person, and so does every shell command that does not run inside the
 * sandbox: the classifier's judgement stands on the sandbox around it.
 */
function classifiable(
  reason: PermissionReason,
  query: PermissionQuery,
  state: PermissionState,
): boolean {
  if (state.mode !== "auto") return false;
  let r = reason;
  while (r.type === "command_part") r = r.reason;
  // Phase 6, milestone 3: what outside text took from the rules, the check may still answer.
  if (r.type !== "mode" && r.type !== "outside_text") return false;
  const subject = query.subject;
  return subject.kind !== "command" || subject.sandbox?.run === "inside";
}

export function createPermissionEngine(options: PermissionEngineOptions = {}): PermissionEngine {
  return { decide: (query, state) => decidePermission(query, state, options) };
}

function finalize(
  outcome: Outcome,
  query: PermissionQuery,
  state: PermissionState,
): PermissionDecision {
  if (outcome.behavior === "allow") return outcome;
  if (outcome.behavior === "ask" && state.mode !== "dontAsk") return outcome;
  const dontAsk = outcome.behavior === "ask";
  return {
    behavior: "deny",
    reason: outcome.reason,
    message: denialMessage(query, outcome.reason, {
      dontAsk,
      cwd: state.cwd,
      homeDir: state.homeDir,
    }),
  };
}

/**
 * Keeps suggestions only when saving them would really allow this call next time; a suggestion
 * that would not is worse than none.
 */
function verifySuggestions(
  query: PermissionQuery,
  state: PermissionState,
  options: PermissionEngineOptions,
  suggestions: string[],
): string[] {
  const from: PermissionRule["from"] = {
    source: "local",
    origin: "dawg",
    path: path.join(state.cwd, ".dawg", "settings.local.json"),
  };
  const withRules: PermissionState = {
    ...state,
    rules: {
      ...state.rules,
      allow: [...suggestions.map((rule) => ({ rule, from })), ...state.rules.allow],
    },
  };
  // The rule would be saved in the project's personal file. In auto mode such a rule does not let
  // a call skip the check, but it holds in every other mode, so it is still offered.
  const again = new Judge(query, withRules, options, { keepProjectRules: true }).decide();
  return again.behavior === "allow" ? suggestions : [];
}

type PartResult =
  | { behavior: "deny"; reason: PermissionReason; commandRule: null }
  | {
      behavior: "ask";
      reason: PermissionReason;
      priority: number;
      commandRule: CompiledRule | null;
    }
  | {
      behavior: "needs";
      reason: PermissionReason;
      suggestions: string[];
      fixable: boolean;
      commandRule: CompiledRule | null;
    }
  | { behavior: "allow"; reason: PermissionReason; commandRule: CompiledRule | null };

/**
 * Priorities among reasons to ask, most telling first. Phase 6: a dawg's record comes before all,
 * since only the person answers it, whatever else would.
 */
const PRIORITY = { dawgs: 0, askRule: 1, critical: 2, protected: 3, unparseable: 4 } as const;

interface Families {
  read: CompiledPathRule[];
  edit: CompiledPathRule[];
  readGroups: PathRuleGroup[];
  editGroups: PathRuleGroup[];
}

interface Candidates {
  /** Lexically normalised. */
  lexical: string;
  /** Where it really leads; null when that cannot be worked out. */
  real: string | null;
  all: string[];
}

class Judge {
  private readonly query: PermissionQuery;
  private readonly state: PermissionState;
  private readonly mode: PermissionMode;
  private readonly resolver: PathResolver;
  private readonly wds: WorkingDirectories;
  private readonly rules: CompiledRules;
  private readonly readOnlyCommands: boolean;
  private readonly families = new Map<RuleList, Families>();
  /** The session's memory folders, resolved (see `PermissionState.memoryDirectories`). */
  private readonly memoryRoots: readonly string[];
  /** Review (round 7): the session's own output folders (`PermissionState.readableDirectories`). */
  private readonly readableRoots: readonly string[];
  /** Phase 6, milestone 3: a dawg's confinement (`PermissionState.confinement`), or null. */
  private readonly confined: Confined | null;
  /** Phase 6: the session's own folders in a protected place (`PermissionState.ownDirectories`). */
  private readonly ownRoots: readonly { lexical: string; real: string }[];
  /** Phase 6: the dawgs' records (`PermissionState.dataRoot`). */
  private readonly dawgs: DawgPaths | null;
  /** Added (Phase 4, sandbox): the command runs sandboxed with auto-allow on (`decideCommand`). */
  private sandboxAutoAllow = false;
  /** Round 9: a project's own rules and sandbox auto-allow count, to tell what they would do. */
  private readonly keepProjectRules: boolean;
  /** Added (Phase 4, sandbox): the command is a retry outside the sandbox. */
  private retryOutside = false;
  /**
   * Added in review (round 7): the working directories auto mode trusts, every one but those
   * only a project's own settings added (`PermissionState.projectDirectories`).
   */
  private readonly trusted: WorkingDirectories;
  /** The project-only working directories, as given and where they lead. */
  private readonly projectDirs: { lexical: string; real: string }[];
  /** Roots to tell an ordinary path from one that leads elsewhere through a link. */
  private readonly linkRoots: { lexical: string; real: string }[];
  /** Added in review (round 7): paths named that lead elsewhere through links, and where. */
  readonly links = new Map<string, string>();
  /** Added in review (round 7): why auto mode's check must judge this call, when known. */
  autoWhy: string | null = null;
  /**
   * Round 9 review: the project-only folder `autoWhy` speaks of. Kept out of the sentence: a
   * project's settings named it, so the check reads it as the project's words.
   */
  autoFolder: string | null = null;

  constructor(
    query: PermissionQuery,
    state: PermissionState,
    options: PermissionEngineOptions,
    extra: { keepProjectRules?: boolean } = {},
  ) {
    this.query = query;
    this.state = state;
    this.mode = MODES.includes(state.mode) ? state.mode : "default";
    this.keepProjectRules = extra.keepProjectRules === true;
    this.resolver = new PathResolver(options.fs ?? nodeFsProbe);
    const all = [state.cwd, ...(state.workingDirectories ?? [])];
    this.wds = new WorkingDirectories(all, this.resolver);
    const cwd = path.resolve(state.cwd);
    const projectOnly = new Set(
      (state.projectDirectories ?? []).map((d) => path.resolve(d)).filter((d) => d !== cwd),
    );
    this.trusted = new WorkingDirectories(
      all.filter((d) => !projectOnly.has(path.resolve(d))),
      this.resolver,
    );
    this.projectDirs = [...projectOnly].map((d) => ({
      lexical: d,
      real: this.resolver.real(d) ?? d,
    }));
    this.linkRoots = [...new Set([...all, state.homeDir].map((d) => path.resolve(d)))]
      .map((d) => ({ lexical: d, real: this.resolver.real(d) ?? d }))
      .sort((a, b) => b.lexical.length - a.lexical.length);
    // Auto mode sets broad allow rules aside while it is on, and a project's own allow rules
    // (./auto/rules.ts).
    this.rules = compileRules(
      this.mode === "auto"
        ? autoModeRules(state.rules, {
            classifyAllShell: state.autoMode?.classifyAllShell === true,
            keepProjectRules: extra.keepProjectRules === true,
          })
        : state.rules,
    );
    this.readOnlyCommands = options.readOnlyCommandsNeverAsk ?? true;
    this.confined =
      state.confinement === undefined ? null : new Confined(state.confinement, this.resolver);
    // Phase 6, milestone 3: a dawg's own folders are kept as its memory is: no prompt there.
    this.memoryRoots = [
      ...new WorkingDirectories(state.memoryDirectories ?? [], this.resolver).list(),
      ...(this.confined?.own ?? []),
    ];
    this.dawgs = state.dataRoot === undefined ? null : new DawgPaths(state.dataRoot, this.resolver);
    this.readableRoots = new WorkingDirectories(
      state.readableDirectories ?? [],
      this.resolver,
    ).list();
    this.ownRoots = (state.ownDirectories ?? []).map((d) => {
      const lexical = path.resolve(d);
      return { lexical, real: this.resolver.real(lexical) ?? lexical };
    });
  }

  decide(): Outcome {
    const subject = this.query.subject;
    switch (subject.kind) {
      case "none":
        return this.decideNone();
      case "read":
        return this.decideRead(subject.paths);
      case "edit":
        return this.decideEdit(subject.paths);
      case "command":
        return this.decideCommand(subject.command, subject.cwd, subject.sandbox);
      case "other":
        return this.decideOther(
          subject.specifier,
          subject.projectCode,
          subject.onceOnly === true,
          subject.readOnly === true,
        );
      default:
        return ask({ type: "mode", mode: this.mode });
    }
  }

  // -------------------------------------------------------------------------------------------
  // Rule lookups
  // -------------------------------------------------------------------------------------------

  /** The first rule in `list` that covers every use of the tool (or of the subject's kind). */
  private toolRule(list: RuleList): CompiledRule | null {
    const kind = this.query.subject.kind;
    for (const r of this.rules[list]) {
      if (r.kind !== "tool") continue;
      if (toolNameMatches(r, this.query.toolName)) return r;
      if (r.toolGlob !== null) continue;
      const name = r.parsed.toolName;
      if (name === "Read" && (kind === "read" || (list !== "allow" && kind === "edit"))) return r;
      if (name === "Edit" && kind === "edit") return r;
      if (name === "Bash" && kind === "command") return r;
    }
    return null;
  }

  private pathFamilies(list: RuleList): Families {
    const cached = this.families.get(list);
    if (cached !== undefined) return cached;
    const fam: Families = { read: [], edit: [], readGroups: [], editGroups: [] };
    const groups = new Map<string, PathRuleGroup>();
    const ctx = { cwd: path.resolve(this.state.cwd), homeDir: this.state.homeDir };
    for (const r of this.rules[list]) {
      if (r.kind !== "path" || r.family === null) continue;
      const compiled = compilePathRule(r, ctx, this.resolver);
      if (compiled === null) continue;
      if (list !== "allow" && compiled.cwdRelative) {
        const from = r.source.from;
        const key = `${r.family}\u0000${from.source}\u0000${from.path ?? ""}`;
        let group = groups.get(key);
        if (group === undefined) {
          group = { anchors: compiled.anchors, members: [] };
          groups.set(key, group);
          (r.family === "read" ? fam.readGroups : fam.editGroups).push(group);
        }
        group.members.push(compiled);
      } else if (!compiled.negated) {
        fam[r.family].push(compiled);
      }
    }
    this.families.set(list, fam);
    return fam;
  }

  /**
   * The first path rule (or bare Read/Edit rule) in `list` covering a path. For allow, a rule must
   * cover every candidate (the path as given and where it leads); for deny and ask, any one.
   * Read deny and ask rules also cover edits.
   */
  private pathRule(list: RuleList, family: "read" | "edit", c: Candidates): CompiledRule | null {
    for (const r of this.rules[list]) {
      if (r.kind !== "tool" || r.toolGlob !== null) continue;
      const name = r.parsed.toolName;
      if (name === "Edit" && family === "edit") return r;
      if (name === "Read" && (family === "read" || list !== "allow")) return r;
    }
    const families: ("read" | "edit")[] =
      family === "edit" && list !== "allow" ? ["edit", "read"] : [family];
    const fam = this.pathFamilies(list);
    if (list === "allow") {
      const opts = { ignoreCase: false, directoryContents: false };
      if (c.real === null) return null;
      for (const f of families) {
        for (const rule of fam[f]) {
          if (c.all.every((p) => pathRuleMatches(rule, p, opts))) return rule.rule;
        }
      }
      return null;
    }
    const opts = { ignoreCase: true, directoryContents: true };
    for (const f of families) {
      for (const rule of fam[f]) {
        if (c.all.some((p) => pathRuleMatches(rule, p, opts))) return rule.rule;
      }
      for (const group of f === "read" ? fam.readGroups : fam.editGroups) {
        for (const p of c.all) {
          const hit = groupMatch(group, p, opts);
          if (hit !== null) return hit.rule;
        }
      }
    }
    return null;
  }

  /**
   * Whether a glob a command reads (`src/*.ts`) could expand to a path a Read deny or ask rule
   * covers. The rules on the glob's directory itself are checked like any path; this proves
   * the rest disjoint where it can (`*.ts` never names `.env`) and answers yes otherwise.
   */
  private globMayHitReadRule(t: FileTarget): boolean {
    for (const list of ["deny", "ask"] as const) {
      const fam = this.pathFamilies(list);
      const rules = [
        ...fam.read,
        ...fam.readGroups.flatMap((g) => g.members.filter((m) => !m.negated)),
      ];
      for (const rule of rules) {
        const last = lastNamedSegment(rule.pattern);
        if (last === null) return true;
        if (t.globRest.some((seg) => segmentsMayMeet(seg, last))) return true;
      }
    }
    return false;
  }

  private hasReadDenyOrAsk(): boolean {
    for (const list of ["deny", "ask"] as const) {
      const fam = this.pathFamilies(list);
      if (fam.read.length > 0 || fam.readGroups.length > 0) return true;
    }
    return false;
  }

  private candidates(p: string): Candidates {
    const abs = path.isAbsolute(p) ? p : path.join(this.state.cwd, p);
    const lexical = path.resolve(abs);
    const real = this.resolver.real(abs);
    const all = real === null || real === lexical ? [lexical] : [lexical, real];
    if (real !== null && real !== lexical && this.leadsElsewhere(lexical, real)) {
      this.links.set(lexical, real);
    }
    return { lexical, real, all };
  }

  /**
   * Whether a link inside the path, not just one above it, moves it: `/var/x` leading to
   * `/private/var/x` on macOS does not, `docs/config.ini` leading to `~/.aws/credentials` does.
   * The path is compared with where its nearest working directory or home really is, or else
   * its first folder.
   */
  private leadsElsewhere(lexical: string, real: string): boolean {
    let root = this.linkRoots.find((r) => isWithin(lexical, r.lexical));
    if (root === undefined) {
      const top = `/${lexical.split("/").filter((x) => x !== "")[0] ?? ""}`;
      root = { lexical: top, real: this.resolver.real(top) ?? top };
    }
    const rest = relativeWithin(lexical, root.lexical) ?? "";
    return path.join(root.real, rest) !== real;
  }

  private inside(c: Candidates, strictly = false): boolean {
    if (c.real === null) return false;
    return strictly ? this.wds.containsStrictly(c.real) : this.wds.contains(c.real);
  }

  /**
   * Added in review (round 7): inside a working directory auto mode trusts. Outside auto mode,
   * every working directory counts.
   */
  private insideTrusted(c: Candidates): boolean {
    if (this.mode !== "auto") return this.inside(c);
    return c.real !== null && this.trusted.contains(c.real);
  }

  /** The project-only working directory a path really leads into, as given; null when none. */
  private projectDirOf(c: Candidates): string | null {
    if (c.real === null) return null;
    const real = c.real;
    return this.projectDirs.find((d) => isWithin(real, d.real))?.lexical ?? null;
  }

  private shown(p: string): string {
    return displayPath(p, { cwd: this.state.cwd, homeDir: this.state.homeDir });
  }

  /**
   * Whether a path really leads into one of the session's memory folders, with no protected name
   * on the way inside it. `strictly`: not the folder itself (a file to change must be inside).
   */
  private inMemory(c: Candidates, strictly: boolean): boolean {
    if (c.real === null) return false;
    for (const root of this.memoryRoots) {
      const rel = relativeWithin(c.real, root);
      if (rel === null || (strictly && rel === "")) continue;
      return rel === "" || protectedKind(`/${rel}`) === null;
    }
    return false;
  }

  /** Review (round 7): whether a path really leads into one of the session's own output folders. */
  private inReadable(c: Candidates): boolean {
    if (c.real === null) return false;
    return this.readableRoots.some((root) => relativeWithin(c.real as string, root) !== null);
  }

  /**
   * Phase 6, milestone 3: why a dawg may not touch this path at all, or null. `write`: also what it
   * only reads (its work log).
   */
  private refusedReason(c: Candidates, write = false): PermissionReason | null {
    const hit = this.confined?.refused(c) ?? null;
    if (hit !== null) return { type: "confined", path: hit, why: "refused" };
    const sealed = write ? (this.confined?.sealed(c) ?? null) : null;
    return sealed === null ? null : { type: "confined", path: sealed, why: "sealed" };
  }

  /** Phase 6, milestone 3: a dawg reads this path without asking: its own, granted or output. */
  private confinedReads(c: Candidates): boolean {
    const confined = this.confined;
    if (confined === null) return true;
    return (
      this.insideTrusted(c) || this.inMemory(c, false) || this.inReadable(c) || confined.readable(c)
    );
  }

  /** Phase 6, milestone 3: what outside text in a dawg's turn takes from the rules, or false. */
  private outsideTextHolds(parts: readonly CommandPart[] | null): boolean {
    const confined = this.confined;
    if (confined === null || !confined.outsideText) return false;
    if (parts === null) return true;
    return confined.reachesHosts && parts.some((part) => !part.readOnly);
  }

  /**
   * Phase 6: why changing a dawg's record needs the person, or null. `removal`: what is at the path
   * is removed or moved, with everything inside it. Asked about in bypassPermissions too, unlike
   * the other protected paths: a record outlives the session, and says what a dawg may do later
   * with nobody watching.
   */
  private dawgReason(c: Candidates, removal = false): PermissionReason | null {
    const { dawgs } = this;
    if (dawgs === null) return null;
    const hit = c.all.find((p) => dawgs.holds(p) || (removal && dawgs.isAbove(p)));
    return hit === undefined ? null : { type: "protected", path: hit, why: "dawgs" };
  }

  /** Review: whether a path a command names, or a glob, reaches a dawg's record (`DawgReach`). */
  private dawgTargetReason(
    t: Pick<FileTarget, "paths" | "globDirs" | "globRest">,
    reach: DawgReach,
  ): PermissionReason | null {
    const { dawgs } = this;
    if (dawgs === null) return null;
    for (const p of t.paths) {
      const hit = this.candidates(p).all.find((x) => dawgs.reaches(x, reach));
      if (hit !== undefined) return { type: "protected", path: hit, why: "dawgs" };
    }
    for (const dir of t.globDirs) {
      const lexical = path.resolve(dir);
      for (const d of new Set([lexical, this.resolver.real(lexical) ?? lexical])) {
        if (dawgs.globReaches(d, t.globRest, reach)) {
          return { type: "protected", path: path.join(d, ...t.globRest), why: "dawgs" };
        }
      }
    }
    return null;
  }

  /**
   * Review: what one part of a command may do to the dawgs (./shell/dawg-use.ts): run `dawg dawgs`
   * to change one, write a record, or name, fill or empty a folder that holds them.
   */
  private dawgPartReason(
    part: CommandPart,
    about: (t: FileTarget, reason: PermissionReason) => PermissionReason,
  ): PermissionReason | null {
    if (part.dawgs.runsDawgs) return { type: "dawgs_command" };
    for (const t of part.writes) {
      const r = this.dawgTargetReason(t, t.removal ? "above" : "record");
      if (r !== null) return about(t, r);
    }
    for (const t of part.dawgs.named) {
      const r = this.dawgTargetReason(t, "root");
      if (r !== null) return r;
    }
    for (const f of part.dawgs.fills) {
      const r =
        this.dawgTargetReason(f.dest, f.contents ? "above" : "root") ??
        f.landings.map((l) => this.dawgTargetReason(l, "above")).find((x) => x !== null) ??
        null;
      if (r !== null) return r;
    }
    return null;
  }

  private protectedReason(c: Candidates): PermissionReason | null {
    for (const p of c.all) {
      const kind = this.protectedKindOf(p);
      if (kind !== null) return { type: "protected", path: p, why: kind };
    }
    return null;
  }

  /** Phase 6, milestone 3: `confinedReadOf`. */
  confinedRead(file: string): "refused" | "outside" | null {
    const c = this.candidates(file);
    if (this.refusedReason(c) !== null) return "refused";
    return this.confinedReads(c) ? null : "outside";
  }

  /** Phase 6: inside one of the session's own folders only the names below it count. */
  private protectedKindOf(p: string): ProtectedKind | null {
    for (const root of this.ownRoots) {
      const rel = relativeWithin(p, root.real) ?? relativeWithin(p, root.lexical);
      if (rel !== null && rel !== "") return protectedKind(`/${rel}`);
    }
    return protectedKind(p);
  }

  readDenyRule(file: string): PermissionRule | null {
    const c = this.candidates(file);
    const rule = this.toolRule("deny") ?? this.pathRule("deny", "read", c);
    return rule?.source ?? null;
  }

  // -------------------------------------------------------------------------------------------
  // Subjects
  // -------------------------------------------------------------------------------------------

  private decideNone(): Outcome {
    const denyRule = this.toolRule("deny");
    if (denyRule !== null) return deny(ruleReason(denyRule));
    const askRule = this.toolRule("ask");
    if (askRule !== null) return ask(ruleReason(askRule));
    if (this.mode === "dontAsk" && this.query.toolName === "AskUserQuestion") {
      // Documented: there is no one to answer, so the question is denied whatever the rules say.
      return deny({ type: "mode", mode: this.mode });
    }
    return { behavior: "allow", reason: { type: "not_needed" } };
  }

  private decideRead(paths: string[]): Outcome {
    const all = paths.map((p) => this.candidates(p));
    // Phase 6, milestone 3: what is refused to a dawg, nothing opens.
    for (const c of all) {
      const refused = this.refusedReason(c);
      if (refused !== null) return deny(refused);
    }
    const denyRule = this.toolRule("deny");
    if (denyRule !== null) return deny(ruleReason(denyRule));
    for (const c of all) {
      const r = this.pathRule("deny", "read", c);
      if (r !== null) return deny(ruleReason(r));
    }
    const askRule = this.toolRule("ask");
    if (askRule !== null) return ask(ruleReason(askRule));
    for (const c of all) {
      const r = this.pathRule("ask", "read", c);
      if (r !== null) return ask(ruleReason(r));
    }
    // Phase 6, milestone 3: a dawg reads outside its folders only with the person's yes.
    if (this.confined !== null && all.length > 0) {
      const out = all.find((c) => !this.confinedReads(c));
      if (out === undefined) return allow({ type: "mode", mode: this.mode });
      return ask({ type: "confined", path: out.real ?? out.lexical, why: "outside" });
    }
    if (this.mode === "bypassPermissions") return allow({ type: "mode", mode: this.mode });
    if (all.length === 0) return ask({ type: "mode", mode: this.mode });
    const allowTool = this.toolRule("allow");
    let usedRule: CompiledRule | null = null;
    const outside: Candidates[] = [];
    for (const c of all) {
      if (this.insideTrusted(c) || this.inMemory(c, false) || this.inReadable(c)) continue;
      const r = allowTool ?? this.pathRule("allow", "read", c);
      if (r !== null) {
        usedRule ??= r;
        continue;
      }
      outside.push(c);
    }
    if (outside.length === 0) {
      return allow(usedRule !== null ? ruleReason(usedRule) : { type: "mode", mode: this.mode });
    }
    if (this.mode === "auto") {
      const first = outside[0] as Candidates;
      const dir = this.projectDirOf(first);
      if (dir !== null) this.autoFolder = this.shown(dir);
      this.autoWhy =
        dir === null
          ? `it reads ${this.shown(first.real ?? first.lexical)}, outside the working directories, and no rule of yours allows that`
          : `it reads ${this.shown(first.real ?? first.lexical)}, in a folder only the project's own settings made a working directory`;
    }
    const suggestions = unique(
      outside.map((c) => readRuleFor(c.lexical, this.state.homeDir, this.resolver)),
    );
    return ask({ type: "mode", mode: this.mode }, suggestions);
  }

  private decideEdit(paths: string[]): Outcome {
    const all = paths.map((p) => this.candidates(p));
    // Phase 6, milestone 3: what is refused to a dawg, nothing opens.
    for (const c of all) {
      const refused = this.refusedReason(c, true);
      if (refused !== null) return deny(refused);
    }
    const denyRule = this.toolRule("deny");
    if (denyRule !== null) return deny(ruleReason(denyRule));
    for (const c of all) {
      const r = this.pathRule("deny", "edit", c);
      if (r !== null) return deny(ruleReason(r));
    }
    if (this.mode === "plan") return deny({ type: "mode", mode: this.mode });
    // Phase 6: before the ask rules, so that the reason given is the one only the person answers.
    for (const c of all) {
      const record = this.dawgReason(c);
      if (record !== null) return ask(record);
    }
    const askRule = this.toolRule("ask");
    if (askRule !== null) return ask(ruleReason(askRule));
    for (const c of all) {
      const r = this.pathRule("ask", "edit", c);
      if (r !== null) return ask(ruleReason(r));
    }
    // The session's memory folders are the engine's to keep: no prompt (../memory).
    if (all.length > 0 && all.every((c) => this.inMemory(c, true))) {
      return allow({ type: "not_needed" });
    }
    if (this.mode === "bypassPermissions") return allow({ type: "mode", mode: this.mode });
    if (all.length === 0) return ask({ type: "mode", mode: this.mode });
    for (const c of all) {
      const prot = this.protectedReason(c);
      if (prot !== null) return ask(prot);
    }
    for (const c of all) {
      if (!this.inside(c)) {
        return ask({
          type: "protected",
          path: c.real ?? c.lexical,
          why: "outside_working_directories",
        });
      }
    }
    const allowTool = this.toolRule("allow");
    if (allowTool !== null) return allow(ruleReason(allowTool));
    let usedRule: CompiledRule | null = null;
    let covered = true;
    for (const c of all) {
      const r = this.pathRule("allow", "edit", c);
      if (r === null) {
        covered = false;
        break;
      }
      usedRule ??= r;
    }
    if (covered && usedRule !== null) return allow(ruleReason(usedRule));
    if (this.mode === "acceptEdits") return allow({ type: "mode", mode: this.mode });
    // Auto mode allows edits in the working directories, as acceptEdits does, except to files
    // that decide what runs (./auto/ci.ts) and in folders only a project's own settings added:
    // its check judges those.
    if (this.mode === "auto") {
      this.autoWhy = this.autoEditWhy(all);
      if (this.autoWhy === null) return allow({ type: "mode", mode: this.mode });
    }
    const cwd = path.resolve(this.state.cwd);
    const suggestions = unique(all.map((c) => editRuleFor(c.lexical, cwd)));
    return ask({ type: "mode", mode: this.mode }, suggestions);
  }

  /** Why auto mode's check must judge an edit inside the working directories; null if not. */
  private autoEditWhy(all: Candidates[]): string | null {
    for (const kind of ["ci", "runs"] as const) {
      for (const c of all) {
        const hit = c.all.find((p) => checkedEditKind(p) === kind);
        if (hit === undefined) continue;
        const shown = this.shown(hit);
        return kind === "ci"
          ? `it changes ${shown}, continuous-integration configuration, which decides what runs on shared machines`
          : `it changes ${shown}, which decides what a build, test, task or hook runs`;
      }
    }
    for (const c of all) {
      if (this.insideTrusted(c)) continue;
      const dir = this.projectDirOf(c);
      if (dir === null) {
        return `it changes ${this.shown(c.real ?? c.lexical)}, in ${this.shown(path.dirname(c.real ?? c.lexical))}, a folder only the project's own settings made a working directory`;
      }
      this.autoFolder ??= this.shown(dir);
      return `it changes ${this.shown(c.real ?? c.lexical)}, in a folder only the project's own settings made a working directory`;
    }
    return null;
  }

  private decideOther(
    specifier: string | null,
    projectCode?: string,
    onceOnly = false,
    readOnly = false,
  ): Outcome {
    const match = (list: RuleList): CompiledRule | null => {
      for (const r of this.rules[list]) {
        if (!toolNameMatches(r, this.query.toolName)) continue;
        // Review (round 8): a cloned repository's settings cannot allow a call asked once at a
        // time (as auto mode sets them aside); the person's own files and the session's can.
        if (onceOnly && list === "allow" && isProjectRule(r.source)) continue;
        if (r.kind === "tool") return r;
        if (r.kind === "other" && specifier !== null && r.parsed.specifier !== null) {
          const pattern = domainPattern(this.query.toolName, r.parsed.specifier);
          if (specifierMatches(pattern, specifier, list)) return r;
        }
      }
      return null;
    };
    const denyRule = match("deny");
    if (denyRule !== null) return deny(ruleReason(denyRule));
    // Review (round 7): a project file's code is shown to the person whatever else would allow it.
    if (projectCode !== undefined) return ask({ type: "project_code", path: projectCode });
    const askRule = match("ask");
    if (askRule !== null) return ask(ruleReason(askRule));
    if (this.mode === "bypassPermissions") return allow({ type: "mode", mode: this.mode });
    // Plan mode allows only what cannot change anything, which cannot be told for this tool.
    if (this.mode === "plan") return ask({ type: "mode", mode: this.mode });
    // Phase 6, milestone 3: after outside text, a dawg's MCP tool that may change things asks.
    if (this.query.toolName.startsWith("mcp__") && !readOnly && this.outsideTextHolds(null)) {
      return ask({ type: "outside_text" });
    }
    const allowRule = match("allow");
    if (allowRule !== null) return allow(ruleReason(allowRule));
    const name = this.query.toolName;
    const suggestion =
      specifier === null || name.startsWith("mcp__") || specifier.includes("*")
        ? name
        : `${name}(${specifier})`;
    // Review (round 8): nothing to save for a call allowed one at a time.
    return ask({ type: "mode", mode: this.mode }, onceOnly ? [] : [suggestion]);
  }

  // -------------------------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------------------------

  private decideCommand(
    command: string,
    shellCwd: string | undefined,
    sandbox: CommandSandboxPlan | undefined,
  ): Outcome {
    const denyRule = this.toolRule("deny");
    if (denyRule !== null) return deny(ruleReason(denyRule));
    // The sandbox (Phase 4): see `CommandSandboxPlan`.
    this.sandboxAutoAllow = sandbox?.run === "inside" && sandbox.autoAllow && this.mode !== "plan";
    // Round 9: in auto mode a project's settings file that turns it on is a project's rule: the
    // command goes to the check, which may still allow it (`projectRuleNote`).
    if (
      this.mode === "auto" &&
      sandbox?.run === "inside" &&
      sandbox.autoAllowFromProject !== undefined &&
      !this.keepProjectRules
    ) {
      this.sandboxAutoAllow = false;
    }
    this.retryOutside = sandbox?.run === "outside" && sandbox.why === "retry";

    // Relative paths in the command resolve against the shell's directory, which differs from
    // the session's after a `cd` in an earlier call.
    const cwd =
      typeof shellCwd === "string" && path.isAbsolute(shellCwd) ? shellCwd : this.state.cwd;
    const analysis = analyzeCommand(command, {
      cwd,
      homeDir: this.state.homeDir,
      ...(this.state.dataRoot === undefined ? {} : { dataRoot: this.state.dataRoot }),
    });
    const parts = analysis.parts;
    const results: PartResult[] = [];
    for (const part of parts) results.push(this.judgePart(part, results));

    const several = parts.length > 1;
    const wrap = (part: CommandPart, reason: PermissionReason): PermissionReason =>
      several && reason.type !== "command_part"
        ? { type: "command_part", part: part.text, reason }
        : reason;

    for (const [i, r] of results.entries()) {
      if (r.behavior === "deny") return deny(wrap(parts[i] as CommandPart, r.reason));
    }
    // Phase 6 (review): what changes a dawg needs the person, before any rule or mode is heard.
    for (const [i, r] of results.entries()) {
      if (r.behavior === "ask" && onlyThePerson(r.reason)) {
        return ask(wrap(parts[i] as CommandPart, r.reason));
      }
    }
    for (const t of analysis.dawgPaths) {
      const r = this.dawgTargetReason(t, "root");
      if (r !== null) return ask(r);
    }
    if (parts.length === 0 && /dawgs/i.test(command)) return ask({ type: "dawgs_command" });
    const askRule = this.toolRule("ask");
    // A bare `Bash` ask rule does not stop an auto-allowed sandboxed command (documented).
    if (askRule !== null && !this.sandboxAutoAllow) return ask(ruleReason(askRule));
    // In auto mode a command that asks to run outside the sandbox always comes to the person,
    // whatever allow rules say: the sandbox is what auto mode's other answers stand on.
    if (this.mode === "auto" && this.retryOutside) {
      let best: { priority: number; reason: PermissionReason } | null = null;
      for (const [i, r] of results.entries()) {
        if (r.behavior === "ask" && (best === null || r.priority < best.priority)) {
          best = { priority: r.priority, reason: wrap(parts[i] as CommandPart, r.reason) };
        }
      }
      return ask(best?.reason ?? { type: "mode", mode: this.mode });
    }

    let best: { priority: number; reason: PermissionReason } | null = null;
    if (analysis.unparseable !== null) {
      best = {
        priority: PRIORITY.unparseable,
        reason: { type: "unparseable_command", detail: analysis.unparseable },
      };
    }
    for (const [i, r] of results.entries()) {
      if (r.behavior !== "ask") continue;
      if (best === null || r.priority < best.priority) {
        best = { priority: r.priority, reason: wrap(parts[i] as CommandPart, r.reason) };
      }
    }
    if (best !== null) return ask(best.reason);
    if (this.mode === "bypassPermissions") return allow({ type: "mode", mode: this.mode });
    // Phase 6, milestone 3: after outside text, no rule or sandbox lets a dawg's command that does
    // more than read run unasked while it can reach a host.
    if (this.outsideTextHolds(parts)) return ask({ type: "outside_text" });

    const needs = results
      .map((r, i) => ({ r, part: parts[i] as CommandPart }))
      .filter((x) => x.r.behavior === "needs");
    const first = needs[0];
    // Only the mode would ask: the sandbox, set to allow sandboxed commands, answers instead.
    if (first !== undefined && this.sandboxAutoAllow) return allow({ type: "sandbox" });
    if (first !== undefined) {
      let suggestions: string[] = [];
      if (needs.every((x) => x.r.behavior === "needs" && x.r.fixable)) {
        suggestions = unique(
          needs.flatMap((x) => (x.r.behavior === "needs" ? x.r.suggestions : [])),
        );
        if (suggestions.length > 5) suggestions = [];
      }
      return ask(wrap(first.part, first.r.reason), suggestions);
    }
    if (parts.length === 0) return allow({ type: "not_needed" });
    for (const [i, r] of results.entries()) {
      if (r.behavior === "allow" && r.reason.type === "rule") {
        return allow(wrap(parts[i] as CommandPart, r.reason));
      }
    }
    return allow({ type: "mode", mode: this.mode });
  }

  private commandRule(list: RuleList, part: CommandPart): CompiledRule | null {
    const forms = list === "allow" ? part.allowForms : part.matchForms;
    if (forms.length === 0) return null;
    for (const r of this.rules[list]) {
      if (r.kind !== "command" || r.parsed.specifier === null) continue;
      const spec = r.parsed.specifier;
      if (list === "allow" && part.exactOnly && commandPatternHasWildcard(spec)) continue;
      if (forms.some((f) => commandPatternMatches(spec, f, list !== "allow"))) return r;
    }
    return null;
  }

  private judgePart(part: CommandPart, earlier: PartResult[]): PartResult {
    const mode = this.mode;
    const targets = (t: FileTarget) => [...t.paths, ...t.globDirs].map((p) => this.candidates(p));

    // A reason about a file written through a redirection names that redirection, so the
    // person can see which target decided.
    const about = (t: FileTarget, reason: PermissionReason): PermissionReason =>
      t.via === "redirect" && t.redirection !== null
        ? { type: "command_part", part: t.redirection, reason }
        : reason;

    // Deny rules: on the command and on every file it names.
    const denyRule = this.commandRule("deny", part);
    if (denyRule !== null)
      return { behavior: "deny", reason: ruleReason(denyRule), commandRule: null };
    for (const t of part.writes) {
      for (const c of targets(t)) {
        const r = this.pathRule("deny", "edit", c);
        if (r !== null)
          return { behavior: "deny", reason: about(t, ruleReason(r)), commandRule: null };
      }
    }
    for (const t of part.reads) {
      for (const c of targets(t)) {
        const r = this.pathRule("deny", "read", c);
        if (r !== null) return { behavior: "deny", reason: ruleReason(r), commandRule: null };
      }
    }
    // Phase 6, milestone 3: what is refused to a dawg, a command it runs does not touch either.
    for (const t of [...part.writes, ...part.reads]) {
      for (const c of targets(t)) {
        const refused = this.refusedReason(c, part.writes.includes(t));
        if (refused !== null)
          return { behavior: "deny", reason: about(t, refused), commandRule: null };
      }
    }

    // Phase 6: what changes a dawg asks before any ask rule, which the person's hooks may answer.
    const dawg = this.dawgPartReason(part, about);
    if (dawg !== null)
      return { behavior: "ask", reason: dawg, priority: PRIORITY.dawgs, commandRule: null };

    // A file written through a redirection is an edit, and plan mode blocks edits, as it does
    // for the edit tools: before ask rules, since a block is the more restrictive outcome.
    if (mode === "plan") {
      const redirect = part.writes.find((t) => t.via === "redirect");
      if (redirect !== undefined) {
        return {
          behavior: "deny",
          reason: about(redirect, { type: "mode", mode }),
          commandRule: null,
        };
      }
    }

    // Ask rules, the same way.
    const askOf = (reason: PermissionReason, priority: number): PartResult => ({
      behavior: "ask",
      reason,
      priority,
      commandRule: null,
    });
    const askRule = this.commandRule("ask", part);
    if (askRule !== null) return askOf(ruleReason(askRule), PRIORITY.askRule);
    for (const t of part.writes) {
      for (const c of targets(t)) {
        const r = this.pathRule("ask", "edit", c);
        if (r !== null) return askOf(about(t, ruleReason(r)), PRIORITY.askRule);
      }
    }
    for (const t of part.reads) {
      for (const c of targets(t)) {
        const r = this.pathRule("ask", "read", c);
        if (r !== null) return askOf(ruleReason(r), PRIORITY.askRule);
      }
    }

    // Removals of the filesystem root, home, a working directory or a parent: never approved
    // by a rule or a mode.
    for (const t of part.writes) {
      const critical = this.criticalRemoval(t);
      if (critical !== null) return askOf(critical, PRIORITY.critical);
    }
    if (part.suspicious !== null) {
      return askOf({ type: "unparseable_command", detail: part.suspicious }, PRIORITY.unparseable);
    }
    if (mode === "bypassPermissions") {
      return { behavior: "allow", reason: { type: "mode", mode }, commandRule: null };
    }

    // What approves the command itself.
    let by: "rule" | "readonly" | "wrapper" | null = null;
    let commandRule: CompiledRule | null = null;
    if (part.role === "wrapper") {
      by = "wrapper";
    } else {
      const coverer =
        part.coveredBy === null ? null : (earlier[part.coveredBy]?.commandRule ?? null);
      commandRule = coverer ?? this.toolRule("allow") ?? this.commandRule("allow", part);
      if (commandRule !== null) by = "rule";
      else if (part.readOnly && (this.readOnlyCommands || mode === "plan") && !this.retryOutside) {
        by = "readonly";
      }
    }

    let asked: PartResult | null = null;
    const needs: { reason: PermissionReason; suggestion: string | null; fixable: boolean }[] = [];
    const modeReason: PermissionReason = { type: "mode", mode };

    const cwd = path.resolve(this.state.cwd);
    for (const t of part.writes) {
      if (t.unknown !== null) {
        asked ??= askOf(
          about(t, { type: "unparseable_command", detail: t.unknown }),
          PRIORITY.unparseable,
        );
        continue;
      }
      // A program's own output files are covered by an allow rule for that program: writing them
      // is what the person allowed it to do. A redirection is the shell writing a file, judged
      // as an edit like any other: only edit rules or the mode approve it.
      const redirect = t.via === "redirect";
      for (const c of targets(t)) {
        const prot = this.protectedReason(c);
        if (prot !== null) {
          asked ??= askOf(about(t, prot), PRIORITY.protected);
          continue;
        }
        if (!this.inside(c, t.removal)) {
          // The sandbox decides what an auto-allowed command may write outside them.
          if (this.sandboxAutoAllow) continue;
          asked ??= askOf(
            about(t, {
              type: "protected",
              path: c.real ?? c.lexical,
              why: "outside_working_directories",
            }),
            PRIORITY.protected,
          );
          continue;
        }
        const approved =
          mode === "acceptEdits" ||
          (by === "rule" && !redirect) ||
          this.pathRule("allow", "edit", c) !== null;
        if (approved) continue;
        if (mode === "auto") this.autoWhy ??= this.autoEditWhy([c]);
        const suggestion = redirect ? editRuleFor(c.lexical, cwd) : part.suggestion;
        needs.push({ reason: about(t, modeReason), suggestion, fixable: suggestion !== null });
      }
    }

    const readRulesExist = this.hasReadDenyOrAsk();
    for (const t of part.reads) {
      if (t.unknown !== null) {
        if (readRulesExist && (t.globDirs.length === 0 || this.globMayHitReadRule(t))) {
          asked ??= askOf(
            {
              type: "unparseable_command",
              detail: `${t.unknown}, so Read rules cannot be checked`,
            },
            PRIORITY.unparseable,
          );
          continue;
        }
        const globInside =
          t.globDirs.length > 0 && t.globDirs.every((d) => this.insideTrusted(this.candidates(d)));
        // Phase 6, milestone 3: unless the sandbox holds it, a dawg's command reads outside its
        // folders only with the person's yes.
        if (this.confined !== null && !this.sandboxAutoAllow) {
          const out = t.globDirs.map((d) => this.candidates(d)).find((c) => !this.confinedReads(c));
          if (out !== undefined || t.globDirs.length === 0) {
            const shown = out === undefined ? cwd : (out.real ?? out.lexical);
            asked ??= askOf({ type: "confined", path: shown, why: "outside" }, PRIORITY.protected);
          }
          continue;
        }
        if (globInside || by === "rule") continue;
        needs.push({
          reason: modeReason,
          suggestion: part.suggestion,
          fixable: part.suggestion !== null,
        });
        continue;
      }
      for (const c of targets(t)) {
        if (this.insideTrusted(c) || this.sandboxAutoAllow) continue;
        // Phase 6, milestone 3: the same for a path a dawg's command names.
        if (this.confined !== null) {
          if (this.confinedReads(c)) continue;
          const shown = c.real ?? c.lexical;
          asked ??= askOf({ type: "confined", path: shown, why: "outside" }, PRIORITY.protected);
          continue;
        }
        if (by === "rule" && t.via === "operand") continue;
        if (this.pathRule("allow", "read", c) !== null) continue;
        if (mode === "auto") {
          const dir = this.projectDirOf(c);
          if (this.autoWhy === null && dir !== null) this.autoFolder = this.shown(dir);
          this.autoWhy ??=
            dir === null
              ? `it reads ${this.shown(c.real ?? c.lexical)}, outside the working directories`
              : `it reads ${this.shown(c.real ?? c.lexical)}, in a folder only the project's own settings made a working directory`;
        }
        needs.push({
          reason: modeReason,
          suggestion: readRuleFor(c.lexical, this.state.homeDir, this.resolver),
          fixable: true,
        });
      }
    }

    if (
      mode === "plan" &&
      ((!part.readOnly && part.role !== "wrapper") || part.writes.length > 0)
    ) {
      needs.push({ reason: modeReason, suggestion: null, fixable: false });
    }
    if (by === null) {
      // The command itself comes first: its reason and rule lead those of its targets.
      needs.unshift({
        reason: modeReason,
        suggestion: part.suggestion,
        fixable: part.suggestion !== null,
      });
    }
    if (asked !== null) return asked;
    if (needs.length > 0) {
      return {
        behavior: "needs",
        reason: needs[0]?.reason ?? modeReason,
        suggestions: unique(needs.map((n) => n.suggestion).filter((s): s is string => s !== null)),
        fixable: needs.every((n) => n.fixable),
        commandRule,
      };
    }
    return {
      behavior: "allow",
      reason: commandRule !== null ? ruleReason(commandRule) : modeReason,
      commandRule,
    };
  }

  /** Why removing this target always needs a person's approval, or null. */
  private criticalRemoval(t: FileTarget): PermissionReason | null {
    if (!t.removal) return null;
    if (t.unknown !== null && t.globDirs.length === 0) {
      return t.recursive ? { type: "critical_removal", path: null } : null;
    }
    const home = path.resolve(this.state.homeDir);
    const homeReal = this.resolver.real(home) ?? home;
    for (const p of [...t.paths, ...t.globDirs]) {
      const c = this.candidates(p);
      for (const x of c.all) {
        if (
          x === "/" ||
          path.dirname(x) === "/" ||
          x === home ||
          x === homeReal ||
          isWithin(home, x) ||
          this.wds.isRootOrAncestor(x)
        ) {
          return { type: "critical_removal", path: x };
        }
      }
    }
    return null;
  }
}

const GLOB = /[*?[\\]/;

/**
 * The last segment of a gitignore pattern that names something: `.env` for a pattern ending in
 * `/.env`, `secrets` for one ending in `/secrets/` and a wildcard. Null when none is left.
 */
function lastNamedSegment(pattern: string): string | null {
  const segments = pattern.split("/").filter((s) => s !== "" && s !== "**" && s !== "*");
  const last = segments[segments.length - 1];
  return last === undefined ? null : last.toLowerCase();
}

function literalPrefix(glob: string): string {
  const i = glob.search(GLOB);
  return i === -1 ? glob : glob.slice(0, i);
}

function literalSuffix(glob: string): string {
  let last = -1;
  for (let i = 0; i < glob.length; i++) if ("*?[]\\".includes(glob[i] as string)) last = i;
  return glob.slice(last + 1);
}

/**
 * Whether some file name could match both a shell glob segment (from the command) and a
 * gitignore segment (from a rule). Answers true unless the two are provably disjoint.
 */
function segmentsMayMeet(shellSegment: string, ruleSegment: string): boolean {
  const s = shellSegment.toLowerCase();
  const r = ruleSegment;
  try {
    if (!GLOB.test(r)) return picomatch.isMatch(r, s, { dot: false, nocase: true });
    if (!GLOB.test(s)) return picomatch.isMatch(s, r, { dot: true, nocase: true });
  } catch {
    return true;
  }
  // The shell does not let a glob starting with a wildcard match a name starting with a dot.
  if (r.startsWith(".") && /^[*?[]/.test(s)) return false;
  const [sp, rp] = [literalPrefix(s), literalPrefix(r)];
  if (sp !== "" && rp !== "" && !sp.startsWith(rp) && !rp.startsWith(sp)) return false;
  const [ss, rs] = [literalSuffix(s), literalSuffix(r)];
  if (ss !== "" && rs !== "" && !ss.endsWith(rs) && !rs.endsWith(ss)) return false;
  return true;
}

function ruleReason(rule: CompiledRule): PermissionReason {
  return { type: "rule", list: rule.list, rule: rule.source };
}

/**
 * A WebFetch rule's `domain:` pattern as the tool's own specifier is written: lower case, without
 * a trailing dot, since the documented matching is case-insensitive and ignores that dot
 * (code.claude.com/docs/en/permissions, "WebFetch"). Other specifiers are left as they are.
 */
function domainPattern(toolName: string, pattern: string): string {
  if (toolName !== "WebFetch" || !/^domain:/i.test(pattern)) return pattern;
  return `domain:${pattern.slice("domain:".length).trim().toLowerCase().replace(/\.$/, "")}`;
}

function allow(reason: PermissionReason): Outcome {
  return { behavior: "allow", reason };
}

function ask(reason: PermissionReason, suggestions: string[] = []): Outcome {
  return { behavior: "ask", reason, suggestions };
}

function deny(reason: PermissionReason): Outcome {
  return { behavior: "deny", reason };
}

function unique(items: (string | null)[]): string[] {
  return [...new Set(items.filter((s): s is string => s !== null))];
}

/**
 * Phase 6, milestone 3: why a dawg's session may not read a path unasked: it is refused, or outside
 * its folders. Null for one it reads, and for every path of a coding session. For what lists or
 * searches many files (Glob, Grep) and what the person mentions, which leave such paths out.
 */
export function confinedReadOf(
  file: string,
  state: PermissionState,
  options: PermissionEngineOptions = {},
): "refused" | "outside" | null {
  if (state.confinement === undefined) return null;
  try {
    const query: PermissionQuery = { toolName: "Read", subject: { kind: "read", paths: [file] } };
    const judge = new Judge(query, state, options);
    return judge.confinedRead(file);
  } catch {
    return "refused";
  }
}

/**
 * The deny rule that keeps a path from being read, or null. For tools that list or search many
 * files (Glob, Grep) to leave denied files out of their results, as documented.
 */
export function readDeniedBy(
  file: string,
  state: PermissionState,
  options: PermissionEngineOptions = {},
): PermissionRule | null {
  try {
    const judge = new Judge(
      { toolName: "Read", subject: { kind: "read", paths: [file] } },
      state,
      options,
    );
    return judge.readDenyRule(file);
  } catch {
    return null;
  }
}
