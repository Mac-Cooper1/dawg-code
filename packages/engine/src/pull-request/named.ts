/**
 * One pull request, named: its repository (host, owner and name) and its number, with no folder of
 * anybody's asked (Phase 6, milestone 18: a dawg's trigger on a pull request's checks,
 * ../dawgs/trigger-checks.ts). Where ./lookup.ts takes the branch and the remote from the session's
 * folder, this takes neither: gh or glab is pointed at the named repository by `--repo`, and runs in
 * a folder of dawg-code's own, so no repository's configuration says what is read.
 *
 * - The same rule for which of the two is asked: gitlab.com is glab's alone; on any other host gh
 *   goes first, and glab only when gh shows it does not know the host.
 * - What is answered counts only when it is that repository's pull request of that number.
 * - The same readers as ./lookup.ts and ./gitlab.ts, the same time and size limits, an argv list,
 *   and programs found outside the dawg's folders (./locate.ts).
 * - A problem is one line, with no way to mend it: nobody is asked to sign in from here.
 */
import path from "node:path";
import type { PullRequest, Repository } from "@dawg/protocol";
import { quietEnv } from "./git.ts";
import { glabMissing, glabSignedOut, lookUpMergeRequest } from "./gitlab.ts";
import { findProgram, searchDirs } from "./locate.ts";
import {
  classify,
  GH_MAX_BYTES,
  GH_TIMEOUT_MS,
  PR_FIELDS,
  parsePullRequest,
  pullRequestRepo,
  sameRepository,
} from "./lookup.ts";
import { runProcess } from "./run.ts";
import type { PullRequestOptions } from "./tracker.ts";
import { trafficOffIn } from "./traffic.ts";

export interface NamedPullRequest extends Repository {
  number: number;
}

export type NamedAnswer =
  | { kind: "found"; pullRequest: PullRequest }
  /** Not read, and why, in one line. `off`: lookups are switched off, so nothing was run. */
  | { kind: "problem"; why: string; off?: true };

export interface NamedDeps extends PullRequestOptions {
  /** A folder of dawg-code's own, where gh and glab run. */
  cwd: string;
  /** Folders no program is taken from: the data root, and what the dawg may write. */
  exclude: readonly string[];
  signal?: AbortSignal;
}

/** A named repository as `--repo` takes it. Every part was checked where it was named. */
function repoArgument(wanted: NamedPullRequest): string {
  return `--repo=${wanted.host}/${wanted.owner}/${wanted.name}`;
}

export async function lookUpNamed(wanted: NamedPullRequest, deps: NamedDeps): Promise<NamedAnswer> {
  const base = (deps.env ?? (() => process.env))();
  const off = trafficOffIn(base) || ((await deps.trafficOff?.().catch(() => false)) ?? false);
  if (off) {
    return {
      kind: "problem",
      why: "Pull request lookups are off: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set.",
      off: true,
    };
  }
  const dirs = await (deps.dirs ?? searchDirs)(base, deps.exclude);
  const find = (name: "gh" | "glab") =>
    deps.find !== undefined ? deps.find(name, deps.exclude) : findProgram(name, dirs);
  const env: NodeJS.ProcessEnv = {
    ...quietEnv(base),
    PATH: dirs.join(path.delimiter),
    // Neither looks for a repository above the folder it runs in.
    GIT_CEILING_DIRECTORIES: path.dirname(deps.cwd),
  };
  // gh sends this token to any host but GitHub's own. The host here was read from a file a dawg may
  // have written, so it goes only to the host the person set it for; another has gh's own sign-in.
  if (base.GH_HOST?.toLowerCase() !== wanted.host) {
    delete env.GH_ENTERPRISE_TOKEN;
    delete env.GITHUB_ENTERPRISE_TOKEN;
  }
  if (wanted.host === "gitlab.com") return askGitLab(wanted, deps, env, find);
  const github = await askGitHub(wanted, deps, env, find);
  if (github.answer.kind === "found" || wanted.host === "github.com" || !github.unknownHost) {
    return github.answer;
  }
  const gitlab = await askGitLab(wanted, deps, env, find);
  // glab knows it no better: gh's words stand, as ./lookup.ts has it.
  return gitlab.kind === "found" ? gitlab : github.answer;
}

async function askGitHub(
  wanted: NamedPullRequest,
  deps: NamedDeps,
  env: NodeJS.ProcessEnv,
  find: (name: "gh" | "glab") => Promise<string | null>,
): Promise<{ answer: NamedAnswer; unknownHost: boolean }> {
  const problem = (why: string, unknownHost = false) => ({
    answer: { kind: "problem" as const, why },
    unknownHost,
  });
  const gh = await find("gh");
  if (gh === null) return problem("The GitHub CLI (gh) is not installed.", true);
  const args = ["pr", "view", String(wanted.number), repoArgument(wanted), "--json", PR_FIELDS];
  const run = await (deps.run ?? runProcess)(gh, args, {
    cwd: deps.cwd,
    env,
    timeoutMs: GH_TIMEOUT_MS,
    maxBytes: GH_MAX_BYTES,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (run.exitCode !== 0) {
    const found = classify(run, wanted);
    if (found === null) return problem("There is no such pull request, or gh may not see it.");
    if (found.kind === "signed-out") {
      return problem(`gh is not signed in to ${wanted.host}.`, true);
    }
    return problem(found.message, found.kind === "gh-missing" || found.kind === "no-github-remote");
  }
  const parsed = parsePullRequest(run.stdout);
  if (parsed === null) return problem("gh's answer could not be read.");
  const repo = pullRequestRepo(parsed.pullRequest.url === "" ? null : parsed.pullRequest.url);
  if (
    repo === null ||
    !sameRepository(repo, wanted) ||
    parsed.pullRequest.number !== wanted.number
  ) {
    return problem("gh answered for another pull request, so it is not used.");
  }
  return { answer: { kind: "found", pullRequest: parsed.pullRequest }, unknownHost: false };
}

async function askGitLab(
  wanted: NamedPullRequest,
  deps: NamedDeps,
  env: NodeJS.ProcessEnv,
  find: (name: "gh" | "glab") => Promise<string | null>,
): Promise<NamedAnswer> {
  const glab = await find("glab");
  if (glab === null) return { kind: "problem", why: plain(glabMissing().message) };
  const answer = await lookUpMergeRequest({
    glab,
    cwd: deps.cwd,
    env,
    run: deps.run ?? runProcess,
    repo: { host: wanted.host, owner: wanted.owner, name: wanted.name },
    number: wanted.number,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  switch (answer.kind) {
    case "merge-request":
      return { kind: "found", pullRequest: answer.pullRequest };
    case "none":
      return { kind: "problem", why: "There is no such merge request, or glab may not see it." };
    case "unknown-host":
      return { kind: "problem", why: plain(glabSignedOut(wanted.host).message) };
    case "other-project":
      return {
        kind: "problem",
        why: "glab answered for another merge request, so it is not used.",
      };
    case "problem":
      return { kind: "problem", why: plain(answer.problem.message) };
  }
}

/** A problem's first part: what is wrong, without "so merge request status cannot be shown". */
function plain(message: string): string {
  return message.replace(/, so merge request status cannot be shown\.$/, ".");
}
