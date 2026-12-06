/**
 * Language servers in the compatibility report: each well-known server a project's languages
 * call for (detect.ts), installed or not. A plugin's servers are listed with the plugin's parts
 * (../plugins/report.ts). Whether one may run, and whether it is running, is the engine's to add:
 * its consent turns an installed server's item to "needs-approval" until the person approves it.
 */
import path from "node:path";
import type { CompatItem } from "@dawg/protocol";
import { commandLine } from "../mcp/config.ts";
import type { ReportContext } from "../report/types.ts";
import { type DetectedServer, detectLanguageServers, type ProgramFinder } from "./detect.ts";
import { languageServerItemName } from "./servers.ts";

/** ".ts, .tsx and .js" */
export function extensionList(extensions: readonly string[]): string {
  if (extensions.length <= 1) return extensions.join("");
  return `${extensions.slice(0, -1).join(", ")} and ${extensions.at(-1)}`;
}

/** The report's item for one detected server, before consent and running state. */
export function languageServerItem(found: DetectedServer): CompatItem {
  const { server } = found;
  const extensions = Object.keys(server.extensions);
  const name = languageServerItemName(server.name);
  if (found.command === null) {
    return {
      kind: "other",
      name,
      source: { path: found.evidence, origin: "dawg", scope: "project" },
      status: "not-supported",
      notes: [
        `Not installed. The project has ${server.label} files (${path.basename(found.evidence)}); with ${server.name} installed, dawg reports the problems an edit brings and offers the LSP tool. To install it: ${server.install}.`,
      ],
      languageServer: {
        server: server.name,
        state: "not-installed",
        command: commandLine(server.name, server.args),
        extensions,
      },
    };
  }
  return {
    kind: "other",
    name,
    source: { path: found.command, origin: "dawg", scope: "project" },
    status: "loaded",
    notes: [
      `Runs ${commandLine(found.command, server.args)} in the project's folder for ${extensionList(extensions)} files, once one is read or edited.`,
    ],
    languageServer: {
      server: server.name,
      state: "ready",
      command: commandLine(found.command, server.args),
      extensions,
    },
  };
}

export async function languageServerReportItems(
  context: ReportContext,
  find?: ProgramFinder,
): Promise<CompatItem[]> {
  if (context.projectDir === null) return [];
  const found = await detectLanguageServers({
    projectDir: context.projectDir,
    homeDir: context.homeDir,
    ...(find === undefined ? {} : { find }),
  });
  return found.map(languageServerItem);
}
