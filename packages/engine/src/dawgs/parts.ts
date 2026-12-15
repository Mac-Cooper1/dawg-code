/**
 * What a chat reads that a coding session reads too, cut down to what is for a dawg (Phase 6,
 * milestone 2).
 */
import path from "node:path";
import {
  type InstructionSet,
  type LoadInstructionsOptions,
  loadInstructions,
  type SkillDefinition,
} from "@dawg/compat";
import { SessionSkills } from "../skills/session-skills.ts";
import type { DawgRecord } from "./record.ts";

/**
 * The instruction files of a chat: none of the person's, which are for coding, so none to start
 * with. A repository in the home has its own, which load when the dawg works with its files.
 */
export async function chatInstructions(options: LoadInstructionsOptions): Promise<InstructionSet> {
  const set = await loadInstructions(options);
  const home = path.resolve(options.cwd);
  const inHome = (file: string) => {
    const relative = path.relative(home, file);
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  return {
    files: [],
    problems: [],
    externalFiles: [],
    totalSize: 0,
    forFile: async (file) => {
      const batch = await set.forFile(file);
      const files = batch.files.filter(
        ({ kind, path: from }) => kind !== "user" && kind !== "user-rule" && inHome(from),
      );
      return { ...batch, files };
    },
  };
}

/**
 * The person's skills, after the dawg's list, and the embedding program's when it has one. A dawg
 * without Bash runs no command through a skill either.
 */
export function chatSkills(
  record: DawgRecord,
  input: {
    homeDir: string;
    cwd: string;
    projectDir: string;
    contextWindow: number | null;
    plugins: readonly SkillDefinition[];
    /** The embedding program's list (`@dawg/sdk`'s `skills`), if it has one. */
    only: readonly string[] | undefined;
    /** Where the embedding program turned skills' commands off. */
    noShell: boolean;
  },
): Promise<SessionSkills> {
  const { tools, skills } = record;
  const { only, ...where } = input;
  const both = skills === "all" ? only : skills.filter((name) => only?.includes(name) ?? true);
  return SessionSkills.load({
    ...where,
    ...(both === undefined ? {} : { only: both }),
    noShell: input.noShell || (tools !== "all" && !tools.includes("Bash")),
  });
}
