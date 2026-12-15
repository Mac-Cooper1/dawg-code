/**
 * What a chat reads that a coding session reads too, cut down to what is for a dawg (Phase 6,
 * milestone 2).
 */
import path from "node:path";
import {
  type InstructionFile,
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
 * Milestone 3 (review): the instruction files a dawg's work makes relevant, read again in its
 * sandbox: a `CLAUDE.md` in its home could be a link it made to a file of the person's. What
 * cannot be read there is left out. Their imports are not expanded: each would be a read outside
 * the sandbox.
 */
export function readThrough(
  set: InstructionSet,
  read: (file: string) => Promise<string | null>,
): InstructionSet {
  return {
    ...set,
    forFile: async (file) => {
      const batch = await set.forFile(file);
      const files: InstructionFile[] = [];
      for (const found of batch.files) {
        const text = await read(found.path);
        if (text === null || text.includes("\u0000")) continue;
        const content = text.replace(/\r\n?/g, "\n");
        files.push({ ...found, content, imports: [], size: Buffer.byteLength(content, "utf8") });
      }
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
