/**
 * Preview servers for consent (Phase 4 spec, principle 3; Phase 5, "Browser preview"). An entry
 * of a project's `.claude/launch.json` or `.dawg/launch.json` that has a command runs code the
 * project supplies, so the app's Preview pane starts it only once the person has approved it,
 * through the same trust dialog as the project's hooks. Each entry is hashed with its file, its
 * name and the entry exactly as written, so any change asks again. An entry that only opens a
 * `url` runs nothing and needs no consent.
 */
import {
  describeLaunchCommand,
  type LaunchConfiguration,
  launchEnvText,
  launchFilePaths,
  launchItemName,
  readLaunchFile,
  readLaunchSetup,
} from "@dawg/compat";
import type { CompatSource } from "@dawg/protocol";
import { canonicalJson, fileLabel, sha256, type TrustDefinition } from "../trust/definitions.ts";
import type { CodeTrust } from "../trust/index.ts";

/** One entry's identity for consent: its file, its name and the entry as written. */
export function launchConfigId(
  source: CompatSource,
  config: Pick<LaunchConfiguration, "name" | "raw">,
): string {
  return sha256(
    canonicalJson({
      kind: "launch",
      file: fileLabel(source),
      name: config.name,
      entry: config.raw,
    }),
  );
}

/** Whether an entry starts anything (and so needs consent). */
function runs(config: LaunchConfiguration): boolean {
  return config.status !== "invalid" && config.command !== null;
}

function definition(config: LaunchConfiguration): TrustDefinition {
  const where = config.cwdLabel === "" ? "" : ` in ${config.cwdLabel}`;
  return {
    hash: launchConfigId(config.source, config),
    scope: "project",
    item: {
      kind: "other",
      name: launchItemName(config),
      source: config.source,
      status: "needs-approval",
      notes: [
        `Runs ${describeLaunchCommand(config)}${where}${launchEnvText(config)} when you start it from the Preview pane, from the project's files.`,
      ],
    },
  };
}

/** The project's preview servers that run a command, as the Preview pane would start them. */
export async function launchDefinitions(options: {
  projectDir: string | null;
}): Promise<TrustDefinition[]> {
  if (options.projectDir === null) return [];
  const setup = await readLaunchSetup(options.projectDir).catch(() => null);
  return setup === null ? [] : setup.configurations.filter(runs).map(definition);
}

/** Whether `file` is a project's `.claude/launch.json` or `.dawg/launch.json`. */
export function isLaunchFile(file: string, projectDir: string): boolean {
  return launchFilePaths(projectDir).some((source) => source.path === file);
}

/**
 * The hashes in one launch file now, for `allows`; null when the file is there but cannot be
 * read (consent then refuses it). `projectDir` is the folder holding its `.claude` or `.dawg`.
 */
export async function launchIdsIn(
  source: CompatSource,
  projectDir: string,
): Promise<string[] | null> {
  const file = await readLaunchFile(source, projectDir);
  if (file === null) return [];
  if (file.error !== null) return null;
  return file.configurations.filter(runs).map((config) => launchConfigId(source, config));
}

/**
 * Whether this exact entry may start now: its own hash among the approved ones for the project,
 * never the file read again. Fails closed.
 */
export async function launchConfigAllowed(
  trust: CodeTrust,
  config: LaunchConfiguration,
  projectDir: string,
): Promise<boolean> {
  if (!runs(config)) return false;
  const id = launchConfigId(config.source, config);
  const allowed =
    trust.allowsDefinition === undefined
      ? trust.allows(config.source, projectDir)
      : trust.allowsDefinition(config.source, id, projectDir);
  return allowed.catch(() => false);
}
