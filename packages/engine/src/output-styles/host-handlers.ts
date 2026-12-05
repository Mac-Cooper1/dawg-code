/**
 * The protocol's output style methods, for the host (../host/host.ts): `outputStyles.list` for
 * Settings and the composer, and `outputStyles.select`, which writes the choice to one of dawg's
 * own settings files (never a `.claude` one). An open session keeps its style until its next
 * compaction (./session-style.ts).
 */
import path from "node:path";
import { findOutputStyle, type OutputStyleFolder, writeOutputStyleSetting } from "@dawg/compat";
import type { Handlers } from "@dawg/protocol";
import type { Engine } from "../runtime/engine.ts";
import { RuntimeError } from "../runtime/errors.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { listOutputStyles } from "./list.ts";

type OutputStyleHandlers = Pick<Handlers, "outputStyles.list" | "outputStyles.select">;

function absolute(value: string | null): string | null {
  if (value !== null && !path.isAbsolute(value)) {
    throw new RuntimeError("InvalidParams", "projectDir must be an absolute path.");
  }
  return value;
}

export function outputStyleHandlers(engine: Engine, homeDir: string): OutputStyleHandlers {
  /**
   * The output style folders of the plugins in force: an open session's own, else those the
   * plugins give a session of the project now, so a plugin's style can be listed and chosen.
   */
  const pluginFolders = async (
    projectDir: string | null,
    session: SessionRuntime | undefined,
  ): Promise<readonly OutputStyleFolder[]> => {
    if (session !== undefined && !session.closed) return session.outputStyleFolders;
    const parts = await engine.plugins.components(projectDir, projectDir).catch(() => null);
    return parts?.outputStyleFolders ?? [];
  };
  return {
    "outputStyles.list": async (params) => {
      const projectDir = absolute(params.projectDir);
      const session = params.sessionId === undefined ? undefined : engine.get(params.sessionId);
      const listing = await listOutputStyles({
        homeDir,
        cwd: session?.cwd ?? projectDir,
        projectDir,
        extraFolders: await pluginFolders(projectDir, session),
      });
      return {
        projectDir,
        styles: listing.styles,
        selected: listing.selected,
        active: session === undefined || session.closed ? null : session.outputStyle.name,
        files: listing.files,
      };
    },
    "outputStyles.select": async (params) => {
      const projectDir = absolute(params.projectDir);
      const folders = {
        homeDir,
        cwd: projectDir,
        projectDir,
        extraFolders: await pluginFolders(projectDir, undefined),
      };
      const before = await listOutputStyles(folders);
      const found = findOutputStyle(params.name, before.set);
      if (found === null) {
        throw new RuntimeError("InvalidParams", `No output style is called “${params.name}”.`);
      }
      const written = await writeOutputStyleSetting(found.name, params.scope ?? "local", {
        projectDir,
        homeDir,
      });
      const after = await listOutputStyles(folders);
      return { name: found.name, path: written.path, selected: after.selected };
    },
  };
}
