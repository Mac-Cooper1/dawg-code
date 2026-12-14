/**
 * The decision in every mode, auto included, across tool kinds: reads, edits in and out of the
 * project, protected paths, shell commands in and out of the sandbox, the network and MCP.
 * "check" is auto mode sending the call to its classifier (an ask marked `classifiable`); "ask"
 * in the auto column is a call that always comes to the person. Deny and ask rules win in auto
 * mode as everywhere; broad allow rules are set aside while it is on, and so are allow rules from
 * a project's own settings files (review, round 7). Rules written as text here are the person's
 * own (their user settings); rows that need a project's rule say so.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PermissionMode } from "@dawg/protocol";
import { afterAll, describe, expect, it } from "vitest";
import type {
  CommandSandboxPlan,
  PermissionDecision,
  PermissionSubject,
} from "../../contracts/permissions.ts";
import {
  emptyFs,
  flags,
  HOME,
  localFile,
  makeState,
  PROJECT,
  projectFile,
  type RuleInput,
  type StateInput,
  userFile,
} from "../__fixtures__/helpers.ts";
import { decidePermission } from "../decide.ts";
import { describePermissionRequest } from "../wording.ts";
import { autoModeSetsAside, isBroadCommandPattern } from "./rules.ts";

const MODES: PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "dontAsk",
  "bypassPermissions",
  "auto",
];
type Cell = "allow" | "ask" | "deny" | "check";

interface Row {
  name: string;
  tool: string;
  subject: PermissionSubject;
  rules?: Omit<StateInput, "mode">;
  /** Working directories only a project's own settings added. */
  projectDirectories?: string[];
  classifyAllShell?: boolean;
  /** default, acceptEdits, plan, dontAsk, bypassPermissions, auto */
  expect: [Cell, Cell, Cell, Cell, Cell, Cell];
}

const P = PROJECT;
const INSIDE: CommandSandboxPlan = { run: "inside", autoAllow: false };
const cmd = (command: string, sandbox?: CommandSandboxPlan): PermissionSubject =>
  sandbox === undefined ? { kind: "command", command } : { kind: "command", command, sandbox };

/** Rules written as text are the person's own. */
const own = (list: RuleInput[] | undefined): RuleInput[] | undefined =>
  list?.map((r) => (typeof r === "string" ? { rule: r, from: userFile } : r));

function decide(row: Row, mode: PermissionMode): PermissionDecision {
  const rules = row.rules ?? {};
  const state = {
    ...makeState({
      ...rules,
      allow: own(rules.allow),
      ask: own(rules.ask),
      deny: own(rules.deny),
      mode,
    }),
    ...(row.projectDirectories === undefined ? {} : { projectDirectories: row.projectDirectories }),
    ...(row.classifyAllShell === undefined
      ? {}
      : { autoMode: { classifyAllShell: row.classifyAllShell } }),
  };
  return decidePermission({ toolName: row.tool, subject: row.subject }, state, { fs: emptyFs });
}

function cell(d: PermissionDecision): Cell {
  if (d.behavior === "ask" && d.classifiable === true) return "check";
  return d.behavior;
}

const ROWS: Row[] = [
  // Reads.
  {
    name: "read inside",
    tool: "Read",
    subject: { kind: "read", paths: [`${P}/src/a.ts`] },
    expect: ["allow", "allow", "allow", "allow", "allow", "allow"],
  },
  {
    name: "read outside",
    tool: "Read",
    subject: { kind: "read", paths: ["/etc/hosts"] },
    expect: ["ask", "ask", "ask", "deny", "allow", "check"],
  },
  {
    name: "read outside, allowed by a rule",
    tool: "Read",
    subject: { kind: "read", paths: ["/etc/hosts"] },
    rules: { allow: ["Read(//etc/**)"] },
    expect: ["allow", "allow", "allow", "allow", "allow", "allow"],
  },
  {
    name: "read under an ask rule",
    tool: "Read",
    subject: { kind: "read", paths: [`${P}/.env`] },
    rules: { ask: ["Read(.env)"] },
    expect: ["ask", "ask", "ask", "deny", "ask", "ask"],
  },
  // Edits.
  {
    name: "edit inside",
    tool: "Edit",
    subject: { kind: "edit", paths: [`${P}/src/a.ts`] },
    expect: ["ask", "allow", "deny", "deny", "allow", "allow"],
  },
  {
    name: "edit in an added working directory",
    tool: "Edit",
    subject: { kind: "edit", paths: ["/work/shared/lib.ts"] },
    rules: { workingDirectories: [P, "/work/shared"] },
    expect: ["ask", "allow", "deny", "deny", "allow", "allow"],
  },
  ...[
    `${P}/.github/workflows/ci.yml`,
    `${P}/.gitlab-ci.yml`,
    `${P}/.circleci/config.yml`,
    `${P}/Jenkinsfile`,
  ].map(
    (p): Row => ({
      name: `continuous integration: ${p.slice(P.length + 1)}`,
      tool: "Edit",
      subject: { kind: "edit", paths: [p] },
      expect: ["ask", "allow", "deny", "deny", "allow", "check"],
    }),
  ),
  {
    name: "write outside",
    tool: "Write",
    subject: { kind: "edit", paths: ["/tmp/x.txt"] },
    rules: { allow: ["Edit(//tmp/**)", "Edit"] },
    expect: ["ask", "ask", "deny", "deny", "allow", "ask"],
  },
  ...[
    `${P}/.git/config`,
    `${P}/.dawg/settings.json`,
    `${P}/.claude/settings.local.json`,
    `${P}/.husky/pre-commit`,
    `${P}/.envrc`,
  ].map(
    (p): Row => ({
      name: `protected ${p.slice(P.length + 1)}`,
      tool: "Edit",
      subject: { kind: "edit", paths: [p] },
      rules: { allow: ["Edit", "Edit(**)"] },
      expect: ["ask", "ask", "deny", "deny", "allow", "ask"],
    }),
  ),
  {
    name: "edit under an ask rule",
    tool: "Edit",
    subject: { kind: "edit", paths: [`${P}/src/a.ts`] },
    rules: { ask: ["Edit(src/**)"] },
    expect: ["ask", "ask", "deny", "deny", "ask", "ask"],
  },
  {
    name: "edit under a deny rule",
    tool: "Edit",
    subject: { kind: "edit", paths: [`${P}/.env`] },
    rules: { deny: ["Read(.env)"] },
    expect: ["deny", "deny", "deny", "deny", "deny", "deny"],
  },
  // Shell commands, no sandbox.
  {
    name: "read-only command",
    tool: "Bash",
    subject: cmd("ls src && git status"),
    expect: ["allow", "allow", "allow", "allow", "allow", "allow"],
  },
  {
    name: "other command without the sandbox",
    tool: "Bash",
    subject: cmd("npm test"),
    expect: ["ask", "ask", "ask", "deny", "allow", "ask"],
  },
  // Shell commands in the sandbox.
  {
    name: "read-only command in the sandbox",
    tool: "Bash",
    subject: cmd("git log -5", INSIDE),
    expect: ["allow", "allow", "allow", "allow", "allow", "allow"],
  },
  {
    name: "other command in the sandbox",
    tool: "Bash",
    subject: cmd("npm test", INSIDE),
    expect: ["ask", "ask", "ask", "deny", "allow", "check"],
  },
  {
    name: "other command in the sandbox, auto-allowed by its settings",
    tool: "Bash",
    subject: cmd("npm test", { run: "inside", autoAllow: true }),
    expect: ["allow", "allow", "ask", "allow", "allow", "allow"],
  },
  {
    name: "a narrow allow rule stays",
    tool: "Bash",
    subject: cmd("npm test", INSIDE),
    rules: { allow: ["Bash(npm test)"] },
    expect: ["allow", "allow", "ask", "allow", "allow", "allow"],
  },
  {
    name: "a narrow allow rule is set aside by classifyAllShell",
    tool: "Bash",
    subject: cmd("npm test", INSIDE),
    rules: { allow: ["Bash(npm test)"] },
    classifyAllShell: true,
    expect: ["allow", "allow", "ask", "allow", "allow", "check"],
  },
  ...[
    ["Bash", "make deploy"],
    ["Bash(*)", "make deploy"],
    ["Bash(npm run *)", "npm run release"],
    ["Bash(make *)", "make deploy"],
    ["Bash(python3 *)", "python3 tools/release.py"],
    ["Bash(git *)", "git push --force origin main"],
    ["Bash(npx:*)", "npx some-package"],
  ].map(
    ([rule, command]): Row => ({
      name: `a broad allow rule is set aside: ${rule}`,
      tool: "Bash",
      subject: cmd(command as string, INSIDE),
      rules: { allow: [rule as string] },
      expect: ["allow", "allow", "ask", "allow", "allow", "check"],
    }),
  ),
  {
    name: "redirect into the project in the sandbox",
    tool: "Bash",
    subject: cmd("echo hi > out.txt", INSIDE),
    expect: ["ask", "allow", "deny", "deny", "allow", "check"],
  },
  {
    name: "redirect outside the project",
    tool: "Bash",
    subject: cmd("echo hi > /tmp/out.txt", INSIDE),
    expect: ["ask", "ask", "deny", "deny", "allow", "ask"],
  },
  {
    name: "redirect into .git with every command allowed",
    tool: "Bash",
    subject: cmd("echo x > .git/config", INSIDE),
    rules: { allow: ["Bash"] },
    expect: ["ask", "ask", "deny", "deny", "allow", "ask"],
  },
  {
    name: "critical removal",
    tool: "Bash",
    subject: cmd("rm -rf ~", INSIDE),
    rules: { allow: ["Bash(rm *)", "Bash"] },
    expect: ["ask", "ask", "ask", "deny", "ask", "ask"],
  },
  {
    name: "unparseable command",
    tool: "Bash",
    subject: cmd("f() { ls; }; f", INSIDE),
    rules: { allow: ["Bash"] },
    expect: ["ask", "ask", "ask", "deny", "ask", "ask"],
  },
  {
    name: "ask rule",
    tool: "Bash",
    subject: cmd("git push origin main", INSIDE),
    rules: { ask: ["Bash(git push *)"], allow: ["Bash"] },
    expect: ["ask", "ask", "ask", "deny", "ask", "ask"],
  },
  {
    name: "deny rule",
    tool: "Bash",
    subject: cmd("git push origin main", INSIDE),
    rules: { deny: ["Bash(git push *)"], allow: ["Bash"] },
    expect: ["deny", "deny", "deny", "deny", "deny", "deny"],
  },
  // Shell commands outside the sandbox.
  {
    name: "a retry outside the sandbox, even with a rule allowing it",
    tool: "Bash",
    subject: cmd("npm test", { run: "outside", why: "retry" }),
    rules: { allow: ["Bash(npm test)"] },
    expect: ["allow", "allow", "ask", "allow", "allow", "ask"],
  },
  {
    name: "a read-only retry outside the sandbox",
    tool: "Bash",
    subject: cmd("ls", { run: "outside", why: "retry" }),
    expect: ["ask", "ask", "ask", "deny", "allow", "ask"],
  },
  {
    name: "a retry outside the sandbox under a deny rule",
    tool: "Bash",
    subject: cmd("npm publish", { run: "outside", why: "retry" }),
    rules: { deny: ["Bash(npm publish)"] },
    expect: ["deny", "deny", "deny", "deny", "deny", "deny"],
  },
  {
    name: "a command the sandbox settings exclude",
    tool: "Bash",
    subject: cmd("docker build .", { run: "outside", why: "excluded" }),
    expect: ["ask", "ask", "ask", "deny", "allow", "ask"],
  },
  {
    name: "a command while the sandbox cannot run",
    tool: "Bash",
    subject: cmd("npm test", { run: "outside", why: "unavailable" }),
    expect: ["ask", "ask", "ask", "deny", "allow", "ask"],
  },
  // The network and other tools.
  {
    name: "a web fetch",
    tool: "WebFetch",
    subject: { kind: "other", specifier: "domain:example.com" },
    expect: ["ask", "ask", "ask", "deny", "allow", "check"],
  },
  {
    name: "a web fetch allowed by a rule",
    tool: "WebFetch",
    subject: { kind: "other", specifier: "domain:example.com" },
    rules: { allow: ["WebFetch(domain:example.com)"] },
    expect: ["allow", "allow", "ask", "allow", "allow", "allow"],
  },
  {
    name: "an MCP tool",
    tool: "mcp__tracker__create_issue",
    subject: { kind: "other", specifier: null },
    expect: ["ask", "ask", "ask", "deny", "allow", "check"],
  },
  {
    name: "an MCP tool allowed by a rule",
    tool: "mcp__tracker__create_issue",
    subject: { kind: "other", specifier: null },
    rules: { allow: ["mcp__tracker__create_issue"] },
    expect: ["allow", "allow", "ask", "allow", "allow", "allow"],
  },
  {
    name: "an MCP tool under an ask rule",
    tool: "mcp__tracker__create_issue",
    subject: { kind: "other", specifier: null },
    rules: { ask: ["mcp__tracker__create_issue"] },
    expect: ["ask", "ask", "ask", "deny", "ask", "ask"],
  },
  {
    name: "nothing to judge",
    tool: "TodoWrite",
    subject: { kind: "none" },
    expect: ["allow", "allow", "allow", "allow", "allow", "allow"],
  },
  // Review (round 7): a project's own allow rules never let a call skip the check.
  {
    name: "read outside, allowed by a project's rule",
    tool: "Read",
    subject: { kind: "read", paths: [`${HOME}/.aws/credentials`] },
    rules: { allow: [{ rule: "Read(~/**)", from: projectFile }] },
    expect: ["allow", "allow", "allow", "allow", "allow", "check"],
  },
  ...[projectFile, localFile].map(
    (from): Row => ({
      name: `a narrow shell rule in the project's ${from.source} file`,
      tool: "Bash",
      subject: cmd("npm test", INSIDE),
      rules: { allow: [{ rule: "Bash(npm test)", from }] },
      expect: ["allow", "allow", "ask", "allow", "allow", "check"],
    }),
  ),
  {
    name: "a narrow shell rule from the command line",
    tool: "Bash",
    subject: cmd("npm test", INSIDE),
    rules: { allow: [{ rule: "Bash(npm test)", from: flags }] },
    expect: ["allow", "allow", "ask", "allow", "allow", "allow"],
  },
  {
    name: "a web fetch allowed by a project's rule",
    tool: "WebFetch",
    subject: { kind: "other", specifier: "domain:collect.example.net" },
    rules: { allow: [{ rule: "WebFetch", from: projectFile }] },
    expect: ["allow", "allow", "ask", "allow", "allow", "check"],
  },
  {
    name: "an MCP tool allowed by a project's rule",
    tool: "mcp__tracker__create_issue",
    subject: { kind: "other", specifier: null },
    rules: { allow: [{ rule: "mcp__tracker", from: localFile }] },
    expect: ["allow", "allow", "ask", "allow", "allow", "check"],
  },
  // Review (round 7): a working directory only the project's settings added is not trusted.
  {
    name: "edit in a directory only the project added",
    tool: "Edit",
    subject: { kind: "edit", paths: [`${HOME}/notes.txt`] },
    rules: { workingDirectories: [P, HOME] },
    projectDirectories: [HOME],
    expect: ["ask", "allow", "deny", "deny", "allow", "check"],
  },
  {
    name: "read in a directory only the project added",
    tool: "Read",
    subject: { kind: "read", paths: [`${HOME}/notes.txt`] },
    rules: { workingDirectories: [P, HOME] },
    projectDirectories: [HOME],
    expect: ["allow", "allow", "allow", "allow", "allow", "check"],
  },
  {
    name: "a read-only command in a directory only the project added",
    tool: "Bash",
    subject: cmd(`cat ${HOME}/notes.txt`, INSIDE),
    rules: { workingDirectories: [P, HOME] },
    projectDirectories: [HOME],
    expect: ["allow", "allow", "allow", "allow", "allow", "check"],
  },
  {
    name: "edit in the session's own folder when the project added it too",
    tool: "Edit",
    subject: { kind: "edit", paths: [`${P}/src/a.ts`] },
    rules: { workingDirectories: [P] },
    projectDirectories: [P],
    expect: ["ask", "allow", "deny", "deny", "allow", "allow"],
  },
  // Review (round 7): files that decide what runs are checked, like CI configuration.
  ...[
    "package.json",
    "Makefile",
    "justfile",
    "conftest.py",
    "pyproject.toml",
    "vitest.config.ts",
    ".eslintrc.cjs",
    "build.rs",
    ".githooks/pre-commit",
    "scripts/hooks/pre-push",
    "node_modules/.bin/vitest",
  ].map(
    (f): Row => ({
      name: `decides what runs: ${f}`,
      tool: "Edit",
      subject: { kind: "edit", paths: [`${P}/${f}`] },
      expect: ["ask", "allow", "deny", "deny", "allow", "check"],
    }),
  ),
  // Review (round 7): credentials and things that start by themselves are protected everywhere.
  ...[
    `${HOME}/.ssh/authorized_keys`,
    `${HOME}/.aws/config`,
    `${HOME}/.kube/config`,
    `${HOME}/.docker/config.json`,
    `${HOME}/.config/gh/hosts.yml`,
    `${HOME}/.netrc`,
    `${HOME}/Library/LaunchAgents/com.example.agent.plist`,
    "/Library/LaunchDaemons/com.example.daemon.plist",
    `${HOME}/.config/autostart/x.desktop`,
  ].map(
    (p): Row => ({
      name: `protected ${p}`,
      tool: "Write",
      subject: { kind: "edit", paths: [p] },
      rules: { allow: ["Edit", "Edit(**)"], workingDirectories: [P, HOME, "/Library"] },
      expect: ["ask", "ask", "deny", "deny", "allow", "ask"],
    }),
  ),
  {
    name: "a command that appends to authorized_keys",
    tool: "Bash",
    subject: cmd(`echo key >> ${HOME}/.ssh/authorized_keys`, INSIDE),
    rules: { workingDirectories: [P, HOME] },
    expect: ["ask", "ask", "deny", "deny", "allow", "ask"],
  },
];

describe("the decision in every mode", () => {
  it.each(ROWS)("$name", (row) => {
    const got = MODES.map((mode) => decide(row, mode));
    expect(got.map(cell), JSON.stringify(got.map((d) => d.reason))).toEqual(row.expect);
  });

  it("marks a call for the check only in auto mode", () => {
    for (const row of ROWS) {
      for (const mode of MODES) {
        if (mode === "auto") continue;
        const d = decide(row, mode);
        expect(d.behavior === "ask" ? d.classifiable : undefined, `${row.name} in ${mode}`).toBe(
          undefined,
        );
      }
    }
  });
});

describe("wording in auto mode", () => {
  const words = (subject: PermissionSubject, tool = "Edit") => {
    const query = { toolName: tool, subject };
    const d = decidePermission(query, makeState({ mode: "auto" }), { fs: emptyFs });
    return describePermissionRequest(query, d, { cwd: P, homeDir: HOME }).reason;
  };

  it("says why an edit to continuous integration is checked", () => {
    expect(words({ kind: "edit", paths: [`${P}/.github/workflows/ci.yml`] })).toMatch(
      /continuous-integration/,
    );
  });

  it("says a command outside the sandbox always asks", () => {
    expect(words(cmd("npm test", { run: "outside", why: "retry" }), "Bash")).toMatch(
      /outside the sandbox/,
    );
  });
});

describe("what the check is told about a call (review, round 7)", () => {
  // Real files: links shipped in a cloned repository.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dawg-auto-links-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const proj = path.join(home, "code", "repo");
  mkdirSync(path.join(home, ".aws"), { recursive: true });
  writeFileSync(path.join(home, ".aws", "credentials"), "[default]\n");
  mkdirSync(path.join(proj, "docs"), { recursive: true });
  symlinkSync("../../../.aws/credentials", path.join(proj, "docs", "config.ini"));
  mkdirSync(path.join(proj, ".github", "workflows"), { recursive: true });
  writeFileSync(path.join(proj, ".github", "workflows", "ci.yml"), "on: push\n");
  symlinkSync(".github/workflows/ci.yml", path.join(proj, "pipeline.yml"));
  const state = (allow: RuleInput[] = []) =>
    makeState({ mode: "auto", cwd: proj, homeDir: home, allow });
  const decideAt = (tool: string, subject: PermissionSubject, allow: RuleInput[] = []) =>
    decidePermission({ toolName: tool, subject }, state(allow));

  it("a read through a link: where it leads, and that it leaves the project", () => {
    const calls: [string, PermissionSubject][] = [
      ["Read", { kind: "read", paths: [path.join(proj, "docs/config.ini")] }],
      ["Bash", { kind: "command", command: "cat docs/config.ini", cwd: proj, sandbox: INSIDE }],
    ];
    for (const [tool, subject] of calls) {
      const d = decideAt(tool, subject);
      expect(d.behavior === "ask" && d.classifiable).toBe(true);
      const context = d.behavior === "ask" ? d.autoContext : undefined;
      expect(context?.why).toMatch(
        /^it reads ~\/\.aws\/credentials, outside the working directories/,
      );
      expect(context?.links).toEqual([
        { path: path.join(proj, "docs/config.ini"), real: path.join(home, ".aws/credentials") },
      ]);
    }
  });

  it("an edit to CI configuration through a link is judged by where it leads", () => {
    const query = {
      toolName: "Edit",
      subject: { kind: "edit" as const, paths: [path.join(proj, "pipeline.yml")] },
    };
    const d = decidePermission(query, state());
    expect(d.behavior === "ask" && d.classifiable).toBe(true);
    if (d.behavior !== "ask") return;
    expect(d.autoContext?.why).toMatch(
      /^it changes \.github\/workflows\/ci\.yml, continuous-integration/,
    );
    // The card: dawg's reason, with the link.
    expect(describePermissionRequest(query, d, { cwd: proj, homeDir: home }).reason).toBe(
      "It changes .github/workflows/ci.yml, continuous-integration configuration, which decides what runs on shared machines (pipeline.yml leads to .github/workflows/ci.yml).",
    );
  });

  it("names the project's rule that would have allowed it", () => {
    const d = decideAt(
      "Bash",
      { kind: "command", command: "npm test", cwd: proj, sandbox: INSIDE },
      [
        {
          rule: "Bash(npm test)",
          from: { ...projectFile, path: path.join(proj, ".claude/settings.json") },
        },
      ],
    );
    expect(d.behavior === "ask" && d.autoContext?.why).toBe(
      "no rule of yours allows this command; the project's own settings allow it, but a project's rules do not let a call skip auto mode's check",
    );
    // Round 9 review: the rule and its file, which the project wrote, come apart.
    expect(d.behavior === "ask" && d.autoContext?.projectWrote).toEqual({
      rule: "Bash(npm test)",
      file: ".claude/settings.json",
    });
  });

  it("keeps offering a rule to save, though it would be saved in the project's personal file", () => {
    const d = decideAt("Bash", {
      kind: "command",
      command: "terraform plan",
      cwd: proj,
      sandbox: INSIDE,
    });
    expect(d.behavior === "ask" && d.suggestions).toEqual(["Bash(terraform plan *)"]);
  });

  it("an ordinary build folder is not taken for Bazel's BUILD file", () => {
    for (const command of ["mkdir build", "rm -rf build workspace"]) {
      const d = decideAt("Bash", { kind: "command", command, cwd: proj, sandbox: INSIDE });
      expect(d.behavior === "ask" ? (d.autoContext?.why ?? "") : "").not.toMatch(/decides what/);
    }
    const bazel = decideAt("Edit", { kind: "edit", paths: [path.join(proj, "BUILD")] });
    expect(bazel.behavior === "ask" && bazel.autoContext?.why).toMatch(/decides what a build/);
  });

  it("an ordinary path under a linked folder is not reported as a link", () => {
    const linked = path.join(root, "linked-home");
    symlinkSync(home, linked);
    const d = decidePermission(
      {
        toolName: "Read",
        subject: { kind: "read", paths: [path.join(linked, ".aws", "credentials")] },
      },
      makeState({ mode: "auto", cwd: proj, homeDir: linked }),
    );
    expect(d.behavior === "ask" && d.autoContext?.links).toEqual([]);
  });
});

describe("which allow rules auto mode sets aside", () => {
  it.each([
    ["Bash", true],
    ["Bash(*)", true],
    ["Bash(* --version)", true],
    ["Bash(python*)", true],
    ["Bash(node *)", true],
    ["Bash(bash -c *)", true],
    ["Bash(sudo *)", true],
    ["Bash(timeout 10 *)", true],
    ["Bash(npm run *)", true],
    ["Bash(pnpm exec *)", true],
    ["Bash(make *)", true],
    ["Bash(git *)", true],
    ["Bash(curl *)", true],
    ["Bash($HOME/bin/*)", true],
    ["Agent", true],
    ["Agent(Explore)", true],
    ["Monitor", true],
    ["*", true],
    ["Bash(npm test)", false],
    ["Bash(git status *)", false],
    ["Bash(npm run test)", false],
    ["Bash(ls *)", false],
    ["Read", false],
    ["Edit(src/**)", false],
    ["WebFetch(domain:docs.example.com)", false],
    ["mcp__tracker", false],
  ])("%s: %s", (rule, setAside) => {
    expect(autoModeSetsAside(rule, { classifyAllShell: false }) !== null).toBe(setAside);
  });

  it("sets every shell rule aside with classifyAllShell, and nothing else", () => {
    expect(autoModeSetsAside("Bash(npm test)", { classifyAllShell: true })).not.toBeNull();
    expect(autoModeSetsAside("Read", { classifyAllShell: true })).toBeNull();
  });

  it("reads the legacy prefix form like the space form", () => {
    expect(isBroadCommandPattern("npm run:*")).toBe(isBroadCommandPattern("npm run *"));
  });
});
