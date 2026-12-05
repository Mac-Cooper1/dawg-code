/**
 * The status line's command for consent (Phase 4 spec, principle 3): one in a project's settings
 * file waits for the person's approval, as its hooks do, and so does one in Claude Code's own user
 * settings (approved once, for every project); `~/.dawg`'s needs none. Each is hashed with its
 * file, so a changed command asks again.
 */
import { parseStatusLine, readSettingsObjects, STATUS_LINE_ITEM_NAME } from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import {
  canonicalJson,
  fileLabel,
  needsConsent,
  sha256,
  type TrustDefinition,
} from "../trust/definitions.ts";
import { readConsentJson } from "../trust/files.ts";
import type { CodeTrust } from "../trust/index.ts";

export function statusLineId(source: CompatSource, command: string): string {
  return sha256(canonicalJson({ kind: "statusLine", file: fileLabel(source), command }));
}

function definition(source: CompatSource, command: string): TrustDefinition {
  const fromHome = source.scope === "user";
  return {
    hash: statusLineId(source, command),
    scope: fromHome ? "user" : "project",
    item: {
      kind: "other",
      name: STATUS_LINE_ITEM_NAME,
      source,
      status: "needs-approval",
      notes: [
        fromHome
          ? `Runs ${command} for the status line, from Claude Code's settings in your home folder.`
          : `Runs ${command} for the status line, from the project's files.`,
      ],
    },
  };
}

/** Every settings file's status line that needs consent. Never throws. */
export async function statusLineDefinitions(options: {
  projectDir: string | null;
  homeDir: string;
}): Promise<TrustDefinition[]> {
  const files = await readSettingsObjects(options).catch(() => []);
  const out: TrustDefinition[] = [];
  for (const file of files) {
    if (file.data?.statusLine === undefined || !needsConsent(file.source)) continue;
    const config = parseStatusLine(file.data.statusLine, file.source);
    if (config.status !== "invalid") out.push(definition(file.source, config.command));
  }
  return out;
}

/**
 * Whether this exact command from this file may run: its own hash among the approved ones, not
 * whatever the file holds when it is read again. Without a store that keeps hashes (tests' fakes),
 * the file's consent as a whole.
 */
export async function statusLineAllowed(
  trust: CodeTrust,
  source: CompatSource,
  command: string,
  projectDir: string | null,
): Promise<boolean> {
  if (!needsConsent(source)) return true;
  const allowed =
    trust.allowsDefinition === undefined
      ? trust.allows(source, projectDir)
      : trust.allowsDefinition(source, statusLineId(source, command), projectDir);
  return allowed.catch(() => false);
}

/** The status line's hash in one settings file now, if it has one that needs consent. */
export async function statusLineIdsIn(source: CompatSource): Promise<string[]> {
  if (!needsConsent(source) || !source.path.endsWith(".json")) return [];
  // Read as the settings reader that runs it reads it (../trust/files.ts).
  const read = await readConsentJson(source.path);
  if (read.kind !== "ok") return [];
  const value = read.value.statusLine;
  if (value === undefined) return [];
  const config = parseStatusLine(value, source);
  return config.status === "invalid" ? [] : [statusLineId(source, config.command)];
}
