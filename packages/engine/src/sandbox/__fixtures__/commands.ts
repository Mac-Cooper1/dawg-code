/** Commands run under the real sandbox, as a session's Bash calls, for the tests of what it refuses. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defaultSandboxSettings } from "@dawg/compat";
import { createStateBag, createTestToolContext } from "../../testing/context.ts";
import { createBashTool } from "../../tools/bash/bash.ts";
import { SandboxHost } from "../runtime.ts";
import { SANDBOX_STATE_KEY, SessionSandbox, type SessionSandboxOptions } from "../session.ts";

/** Whether these can run here: a Mac whose sandbox runs. */
export const onMac =
  process.platform === "darwin" &&
  existsSync("/usr/bin/sandbox-exec") &&
  new SandboxHost().availability().available;

/** What the commands write, so that a file they reached is known by it. */
export const MARK = "WRITTEN-BY-THE-COMMAND";

/** Runs a command in `cwd` with the sandbox on, as a coding session's Bash call; gives its text. */
export async function runSandboxed(
  host: SandboxHost,
  command: string,
  cwd: string,
  options: Partial<SessionSandboxOptions> = {},
  allowWrite: string[] = [],
): Promise<string> {
  const state = createStateBag();
  const defaults = defaultSandboxSettings();
  const settings = { ...defaults, enabled: true, filesystem: { ...defaults.filesystem, allowWrite } };
  state.get(
    SANDBOX_STATE_KEY,
    () =>
      new SessionSandbox({
        host,
        settings: () => settings,
        rules: () => ({ allow: [], deny: [] }),
        homeDir: path.join(path.dirname(cwd), "home"),
        ...options,
      }),
  );
  const test = await createTestToolContext({ cwd, state });
  try {
    const out = await createBashTool({ killGraceMs: 300 }).execute({ command }, test.ctx);
    const part = out.content[0];
    return part?.type === "text" ? part.text : "";
  } finally {
    await test.cleanup();
  }
}

/** One command that tries each of these in turn, whatever the others do. */
export const tryEach = (tries: string[]) => tries.map((t) => `{ ${t}; } 2>/dev/null`).join("; ");

/** Writes the mark at a path, making its folders first. */
export const put = (file: string) => `mkdir -p "$(dirname '${file}')"; printf ${MARK} >> '${file}'`;

/** Whether the mark reached the file the disk knows by this name. */
export function reached(dir: string, file: string): boolean {
  const p = path.join(dir, file);
  return existsSync(p) && readFileSync(p, "utf8").includes(MARK);
}

/** None of the person's own git settings reach a test that uses this file, dawg-code's git included. */
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
Object.assign(process.env, GIT_ENV);
const WHO = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
const LOCAL = ["-c", "protocol.file.allow=always"];
/** The same, for a command's own git. */
export const GIT = `git ${[...WHO, ...LOCAL].join(" ")}`;

/** The person's own git, outside any sandbox. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...WHO, ...LOCAL, ...args], {
    cwd,
    stdio: "pipe",
  })
    .toString()
    .trim();
}

/** The person's own `git status`, which may fail. */
export function personLooks(cwd: string): string {
  const ran = spawnSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
  });
  return ran.stdout + ran.stderr;
}

/** A repository with one commit. */
export function repository(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "one");
  return dir;
}

/** Makes `dir` a git folder whose settings run something when git looks at `tree` with it. */
export function plantedGitFolder(dir: string, tree: string, ran: string): string {
  return [
    `mkdir -p '${dir}/objects' '${dir}/refs'`,
    `echo 'ref: refs/heads/main' > '${dir}/HEAD'`,
    `printf '[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tworktree = %s\\n\\tfsmonitor = "touch %s; false"\\n' '${tree}' '${ran}' > '${dir}/config'`,
  ].join("; ");
}
