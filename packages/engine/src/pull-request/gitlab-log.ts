/**
 * Round 8: a GitLab job's log for the agent, from GitLab's documented "get a log file" endpoint,
 * `glab api projects/<project>/jobs/<job>/trace --hostname=<host>`, with the numeric ids of the
 * merge request's own project and the job, and the host of its page (./gitlab.ts), so glab is
 * given digits and a checked host name only.
 *
 * Not `glab ci trace`: it follows a running job until it ends, while the endpoint gives what a
 * running job printed so far, which is offered marked as partial. A finished job's log is the
 * whole job's (GitLab keeps no failed-steps view), so only its tail is kept, as for GitHub's.
 *
 * What comes back is made short and safe as GitHub's is (./log.ts): GitLab's section markers
 * become headings, colour and the terminal's line rewrites go, the last lines within the same caps
 * are kept, and the keys and tokens dawg recognises are taken out. GitLab's own `[MASKED]` stays.
 */
import { redactPrivateKeys } from "@dawg/models";
import { RuntimeError } from "../runtime/errors.ts";
import type { GitLabLogRef } from "./gitlab.ts";
import { glabEnv, hostnameArg } from "./gitlab.ts";
import {
  ANSI,
  type FormattedLog,
  keepTail,
  LOG_LIMIT_BYTES,
  LOG_TAIL_BYTES,
  LOG_TIMEOUT_MS,
} from "./log.ts";
import type { ProcessRunner } from "./run.ts";
import { clip, firstLine } from "./shared.ts";

export interface JobLogDeps {
  glab: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: ProcessRunner;
}

const DIGITS = /^\d{1,20}$/;

export async function fetchJobLog(ref: GitLabLogRef, deps: JobLogDeps): Promise<FormattedLog> {
  // Checked where the ids were read (./gitlab.ts), and again here, before they reach glab.
  // The host is the merge request's page's, so another remote cannot redirect the call.
  const hostname = hostnameArg(ref.host);
  if (!DIGITS.test(ref.projectId) || !DIGITS.test(ref.jobId) || hostname === null) {
    throw new RuntimeError("InvalidParams", "That job's log cannot be fetched.");
  }
  const run = await deps.run(
    deps.glab,
    ["api", `projects/${ref.projectId}/jobs/${ref.jobId}/trace`, hostname],
    {
      cwd: deps.cwd,
      env: glabEnv(deps.env),
      timeoutMs: LOG_TIMEOUT_MS,
      maxBytes: LOG_TAIL_BYTES,
      keep: "tail",
      limitBytes: LOG_LIMIT_BYTES,
    },
  );
  if (run.startError !== null) {
    throw new RuntimeError("InvalidState", `glab could not start (${firstLine(run.startError)}).`);
  }
  if (run.timedOut) {
    throw new RuntimeError(
      "InvalidState",
      `glab did not send the log within ${Math.round(LOG_TIMEOUT_MS / 1000)} seconds.`,
    );
  }
  // Past the limit the tail read so far is still the useful part.
  if (run.exitCode !== 0 && !run.overflow) {
    const said = run.stderr;
    if (/glab auth login|\b401\b|unauthori[sz]ed|not authenticated|not logged in/i.test(said)) {
      throw new RuntimeError(
        "InvalidState",
        "glab is not signed in. Run glab auth login in a terminal.",
      );
    }
    const line = firstLine(said);
    throw new RuntimeError(
      "InvalidState",
      line === "" ? "glab could not fetch the log." : `glab could not fetch the log: ${line}`,
    );
  }
  const log = formatJobLog(unquoted(run.stdout), run.overflow || run.stdoutBytes > LOG_TAIL_BYTES);
  if (log.lines === 0) {
    throw new RuntimeError(
      "InvalidState",
      ref.partial ? "The job has printed nothing yet." : "The job's log is empty.",
    );
  }
  return log;
}

/**
 * The log as text. glab's docs do not say how `glab api` prints a body that is not JSON; should a
 * version print it as one JSON string, it is read back as the text it holds.
 */
function unquoted(stdout: string): string {
  const trimmed = stdout.trim();
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return stdout;
  try {
    const text: unknown = JSON.parse(trimmed);
    return typeof text === "string" ? text : stdout;
  } catch {
    return stdout;
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
/** `section_start:<time>:<name>[options]`, GitLab's mark for a collapsible section. */
const SECTION_START = /^section_start:\d+:([^\s[]+)(?:\[[^\]]*\])?/;
const SECTION_END = /^section_end:\d+:\S*/;

/**
 * A GitLab job log as the agent gets it. Each line's colour goes first; then the line is split at
 * carriage returns, as a terminal rewrites it, and the last text written is kept. A section's
 * start becomes a heading (`== Executing "step_script" stage of the job script ==`, or the
 * section's name), and its end goes. `cut` says lines before `raw` were left out.
 */
export function formatJobLog(raw: string, cut = false): FormattedLog {
  const runs: { heading: string | null; lines: string[] }[] = [{ heading: null, lines: [] }];
  for (const rawLine of raw.replace(/\r\n/g, "\n").split("\n")) {
    const segments = rawLine
      .replace(ANSI, "")
      .split("\r")
      .map((segment) => segment.replace(CONTROL, ""));
    let heading: string | null = null;
    let text: string | null = null;
    let marked = false;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? "";
      const start = SECTION_START.exec(segment);
      if (start !== null) {
        marked = true;
        // The section's title is the text written after its mark.
        const after = [segment.slice(start[0].length), ...segments.slice(index + 1)]
          .filter((part) => !SECTION_START.test(part) && !SECTION_END.test(part))
          .map((part) => part.trim())
          .filter((part) => part !== "");
        heading = clip(after.at(-1) ?? start[1] ?? "", 200) || "Section";
        break;
      }
      const end = SECTION_END.exec(segment);
      if (end !== null) {
        marked = true;
        const rest = segment.slice(end[0].length);
        if (rest.trim() !== "") text = rest;
        continue;
      }
      if (segment !== "") text = segment;
    }
    if (heading !== null) {
      runs.push({ heading, lines: [] });
      continue;
    }
    const last = runs.at(-1);
    if (text !== null) last?.lines.push(text.trimEnd());
    else if (!marked) last?.lines.push("");
  }
  const out: string[] = [];
  for (const run of runs) {
    if (run.heading !== null) out.push(`== ${run.heading} ==`);
    if (run.lines.length === 0) continue;
    // A private key block across lines (even one cut short).
    out.push(...redactPrivateKeys(run.lines.join("\n")).split("\n"));
  }
  // Leading blank lines say nothing.
  while (out.length > 0 && out[0] === "") out.shift();
  return keepTail(out, cut);
}
