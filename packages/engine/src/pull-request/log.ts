/**
 * A failing check's log for the agent: `gh run view <run> --job <job> --log-failed`, the output of
 * the job's failed steps. Only a check run whose page is a GitHub Actions job of the pull
 * request's own repository is fetched (./lookup.ts), and `--repo` names that repository as gh gave
 * it, so gh is given digits and checked names, never text from a client or a check's address.
 *
 * What comes back is made short and safe to send:
 * - gh prints `job<TAB>step<TAB>timestamp line`; each step becomes a heading and the timestamps
 *   and colour go, since they cost the model tokens and say nothing;
 * - only the last lines are kept (a failure's cause is usually at the end), at most
 *   `MAX_LOG_CHARS` characters and `MAX_LOG_LINES` lines, each line cut at `MAX_LINE_CHARS`;
 * - the keys and tokens it recognises are taken out with the diagnostics redaction (@dawg/models):
 *   private key blocks across lines, then every kept line. GitHub's own `***` masks stay. Shapes
 *   it does not know get through, so the app lets the person read the log before sending it.
 * Nothing reaches the agent here: the app puts it in the composer, and the person sends it.
 */
import { redactPrivateKeys, redactSecrets } from "@dawg/models";
import { RuntimeError } from "../runtime/errors.ts";
import { quietEnv } from "./git.ts";
import type { LogRef } from "./lookup.ts";
import type { ProcessRunner } from "./run.ts";
import { firstLine } from "./shared.ts";

export const LOG_TIMEOUT_MS = 60_000;
/** The tail kept of gh's output while it prints. */
export const LOG_TAIL_BYTES = 2 * 1024 * 1024;
/** gh is stopped past this much output; what it printed last is kept. */
export const LOG_LIMIT_BYTES = 64 * 1024 * 1024;
/** What reaches the composer: about 12,000 tokens at most. */
export const MAX_LOG_CHARS = 48_000;
export const MAX_LOG_LINES = 1500;
export const MAX_LINE_CHARS = 2000;

export interface FailedLogDeps {
  gh: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: ProcessRunner;
}

export interface FormattedLog {
  text: string;
  lines: number;
  omittedLines: number;
}

export async function fetchFailedLog(ref: LogRef, deps: FailedLogDeps): Promise<FormattedLog> {
  const run = await deps.run(
    deps.gh,
    [
      "run",
      "view",
      ref.runId,
      "--job",
      ref.jobId,
      "--log-failed",
      `--repo=${ref.host}/${ref.owner}/${ref.name}`,
    ],
    {
      cwd: deps.cwd,
      env: quietEnv(deps.env),
      timeoutMs: LOG_TIMEOUT_MS,
      maxBytes: LOG_TAIL_BYTES,
      keep: "tail",
      limitBytes: LOG_LIMIT_BYTES,
    },
  );
  if (run.startError !== null) {
    throw new RuntimeError("InvalidState", `gh could not start (${firstLine(run.startError)}).`);
  }
  if (run.timedOut) {
    throw new RuntimeError(
      "InvalidState",
      `gh did not send the log within ${Math.round(LOG_TIMEOUT_MS / 1000)} seconds.`,
    );
  }
  if (run.exitCode === 4) {
    throw new RuntimeError("InvalidState", "gh is not signed in. Run gh auth login in a terminal.");
  }
  // Past the limit the tail read so far is still the useful part.
  if (run.exitCode !== 0 && !run.overflow) {
    const line = firstLine(run.stderr);
    throw new RuntimeError(
      "InvalidState",
      line === "" ? "gh could not fetch the log." : `gh could not fetch the log: ${line}`,
    );
  }
  const log = formatLog(run.stdout, run.overflow || run.stdoutBytes > LOG_TAIL_BYTES);
  if (log.lines === 0) {
    throw new RuntimeError("InvalidState", "The check's log has no failed steps to send.");
  }
  return log;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point.
export const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
/** `2024-05-01T12:00:00.1234567Z ` at the start of a log line. */
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/**
 * A line as it is sent: secrets out, then cut at `MAX_LINE_CHARS`. What is redacted runs a little
 * past the cut, so a key that straddles it goes whole rather than leaving its start.
 */
export function shownLine(line: string): string {
  const scanned = redactSecrets(line.slice(0, MAX_LINE_CHARS + 512));
  if (line.length <= MAX_LINE_CHARS && scanned.length <= MAX_LINE_CHARS) return scanned;
  return `${scanned.slice(0, MAX_LINE_CHARS)} … [cut at ${MAX_LINE_CHARS} characters]`;
}

/**
 * gh's `--log-failed` output as the agent gets it. `cut` says lines before `raw` were left out
 * (gh printed more than is read; ./run.ts starts what it keeps at a whole line).
 */
export function formatLog(raw: string, cut = false): FormattedLog {
  // gh's lines without its columns, in runs of the same step.
  const runs: { step: string | null; lines: string[] }[] = [];
  for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
    const clean = rawLine.replace(ANSI, "").replace(CONTROL, "");
    const parts = clean.split("\t");
    const last = runs.at(-1);
    let step = last?.step ?? null;
    let text = clean;
    if (parts.length >= 3) {
      step = (parts[1] ?? "").trim() || step;
      text = parts.slice(2).join("\t").replace(TIMESTAMP, "");
    }
    if (last !== undefined && last.step === step) last.lines.push(text);
    else runs.push({ step, lines: [text] });
  }
  const out: string[] = [];
  for (const run of runs) {
    if (run.step !== null) out.push(`== ${run.step} ==`);
    // A private key block across lines, now that the columns are gone (even one cut short).
    for (const line of redactPrivateKeys(run.lines.join("\n")).split("\n")) {
      if (/^##\[endgroup\]/.test(line)) continue;
      out.push(line.replace(/^##\[group\]/, "").trimEnd());
    }
  }
  return keepTail(out, cut);
}

/**
 * The last lines of a log that fit, each shown as it will be sent (redacted, cut), with a heading
 * (`== step ==`) for the part the kept lines start in when the cut fell inside it. Shared with
 * GitLab's job logs (./gitlab-log.ts).
 */
export function keepTail(lines: readonly string[], cut: boolean): FormattedLog {
  const out = [...lines];
  while (out.length > 0 && (out.at(-1) ?? "") === "") out.pop();

  // The last lines that fit, counted as they will read once redacted.
  const kept: string[] = [];
  let size = 0;
  for (let index = out.length - 1; index >= 0; index -= 1) {
    const line = shownLine(out[index] ?? "");
    if (kept.length >= MAX_LOG_LINES || size + line.length + 1 > MAX_LOG_CHARS) break;
    kept.push(line);
    size += line.length + 1;
  }
  kept.reverse();
  const omittedLines = out.length - kept.length + (cut ? 1 : 0);
  // A heading for the step the kept lines start in, when the cut fell inside it.
  if (omittedLines > 0 && kept.length > 0 && !(kept[0] ?? "").startsWith("== ")) {
    const first = out.length - kept.length;
    for (let index = first - 1; index >= 0; index -= 1) {
      const line = out[index] ?? "";
      if (line.startsWith("== ")) {
        kept.unshift(shownLine(`${line.slice(0, -3)} (continued) ==`));
        break;
      }
    }
  }
  return { text: kept.join("\n"), lines: kept.length, omittedLines };
}
