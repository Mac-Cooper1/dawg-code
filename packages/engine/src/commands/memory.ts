/**
 * `/memory`: where the session's memory and instruction files are, so the person can edit them
 * (Phase 4 spec, "Memory"). It makes the project's memory folder and an empty MEMORY.md when
 * there are none yet, so there is something to open. Clients open the files themselves: the app
 * shows the memory folder in the Files pane, and `dawg` opens MEMORY.md in `$EDITOR`.
 *
 * `/memory import` (round 4) shows what importing Claude Code's auto memory for the project would
 * copy (../memory/import.ts), and `/memory import <code>` copies exactly that. The app opens
 * Settings → Project setup for it, and `dawg` asks yes or no at the terminal instead.
 */
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadInstructions } from "@dawg/compat";
import type { MemoryImportPlan, MemoryImportResult } from "@dawg/protocol";
import {
  claudeMemoryOffer,
  importMemory,
  MEMORY_INDEX,
  MEMORY_MAX_LINES,
  planMemoryImport,
} from "../memory/index.ts";
import { type CommandContext, CommandError, type SlashCommand } from "./types.ts";

/** A path as a person reads it: relative inside the project, `~/` inside home, else absolute. */
export function displayPath(file: string, cwd: string, homeDir: string): string {
  const abs = path.resolve(file);
  const rel = path.relative(cwd, abs);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  const fromHome = path.relative(homeDir, abs);
  if (fromHome !== "" && !fromHome.startsWith("..") && !path.isAbsolute(fromHome)) {
    return `~/${fromHome}`;
  }
  return abs;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** The instruction files that apply, and the usual ones not made yet. */
async function instructionFiles(ctx: CommandContext): Promise<{ path: string; note: string }[]> {
  const cwd = ctx.session.cwd;
  const set = await loadInstructions({ cwd, homeDir: ctx.homeDir, projectDir: cwd });
  const out = new Map<string, string>();
  const kinds: Record<string, string> = {
    user: "yours, for every project",
    project: "the project's",
    local: "yours, for this project",
    agents: "the project's",
    "user-rule": "your rule",
    "project-rule": "the project's rule",
  };
  for (const file of set.files) out.set(file.path, kinds[file.kind] ?? file.kind);
  const usual = [
    { path: path.join(cwd, "CLAUDE.md"), note: "the project's" },
    { path: path.join(cwd, "CLAUDE.local.md"), note: "yours, for this project" },
    { path: path.join(ctx.homeDir, ".claude", "CLAUDE.md"), note: "yours, for every project" },
  ];
  for (const file of usual) {
    if (!out.has(file.path) && !(await exists(file.path))) {
      out.set(file.path, `${file.note}; not made yet`);
    }
  }
  return [...out].map(([file, note]) => ({ path: file, note }));
}

/** A size as a person reads it. */
function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * What importing Claude Code's memory would do, as lines of Markdown: the folders, each file with
 * its size and what happens to it, and the index lines (in a code block: they are shown, not
 * followed). `show` makes a path readable. Also for `dawg`'s own question at the terminal.
 */
export function memoryImportLines(
  plan: MemoryImportPlan,
  show: (file: string) => string,
): string[] {
  if (plan.from === null)
    return ["Claude Code has no memory for this project, so there is nothing to import."];
  const lines = [
    `Claude Code's memory for this project: ${show(plan.from)} (only read)`,
    `dawg's memory for this project: ${show(plan.to)}`,
    "",
  ];
  for (const file of plan.files) {
    const what =
      file.action === "copy"
        ? "copied"
        : file.action === "merge"
          ? `${plan.indexLines.length} ${plan.indexLines.length === 1 ? "line" : "lines"} added to dawg's ${MEMORY_INDEX}, under "${plan.heading.replace(/^#+\s*/, "")}"`
          : file.action === "keep-both"
            ? `kept both: ${file.reason ?? ""}`
            : `skipped: ${file.reason ?? ""}`;
    lines.push(`- ${file.name} (${size(file.bytes)}): ${what}`);
  }
  if (plan.files.length === 0) lines.push("- No files.");
  if (plan.indexLines.length > 0) {
    lines.push("", `Lines for dawg's ${MEMORY_INDEX}:`, "", "```", ...plan.indexLines, "```");
  }
  if (plan.hash === null) lines.push("", "dawg's memory has all of it already: nothing to import.");
  return lines;
}

/** What an import did, in a sentence. */
export function memoryImportDone(result: MemoryImportResult): string {
  const files = `${result.copied} ${result.copied === 1 ? "file" : "files"}`;
  const renamed =
    result.renamed === 0
      ? ""
      : ` (${result.renamed} under another name, since dawg's memory had a different file of that name, which stays as it is)`;
  const index =
    result.indexLines === 0
      ? ""
      : ` and added ${result.indexLines} ${result.indexLines === 1 ? "line" : "lines"} to its ${MEMORY_INDEX}`;
  return `Copied ${files} into dawg's memory${renamed}${index}. Sessions see them from their next start.`;
}

export const memoryCommand: SlashCommand = {
  name: "memory",
  description: "Show the memory folder and instruction files, to edit them",
  // No hint, though it takes `import`: with one, choosing /memory in the app's menu would fill
  // "/memory " instead of running it, and listing the files is what it is mostly for. Its output
  // says when there is something to import, and how.
  argumentHint: null,
  async run(ctx) {
    const s = ctx.session;
    const importing = /^import(?:\s+(\S+))?$/i.exec(ctx.args);
    if (ctx.args !== "" && importing === null) {
      throw new CommandError(ctx.name, "/memory takes no arguments, or import.");
    }
    if (importing !== null) {
      const show = (file: string) => displayPath(file, s.cwd, ctx.homeDir);
      const where = {
        homeDir: ctx.homeDir,
        storeRoot: ctx.engine.storeRoot,
        projectDir: s.projectDir,
      };
      const code = importing[1];
      if (code !== undefined) {
        // InvalidState when either folder changed since the code was shown.
        const result = await importMemory({ ...where, hash: code });
        return { kind: "output", text: memoryImportDone(result) };
      }
      const plan = await planMemoryImport(where);
      const lines = memoryImportLines(plan, show);
      if (plan.hash !== null) {
        lines.push("", `To copy exactly this, run \`/memory import ${plan.hash}\`.`);
      }
      return { kind: "output", text: lines.join("\n") };
    }
    // Round 4: Claude Code's memory for the project, when it has some dawg does not.
    const offer = await claudeMemoryOffer({
      homeDir: ctx.homeDir,
      storeRoot: ctx.engine.storeRoot,
      projectDir: s.projectDir,
    }).catch(() => null);
    const show = (file: string) => displayPath(file, s.cwd, ctx.homeDir);
    const lines: string[] = [];
    const memory = s.memory;
    if (s.promptSet?.memory === false) {
      lines.push(
        `Memory is left out of this session: it started with the ${s.promptSet.id} prompt set (${s.promptSet.about}), so the model neither reads nor keeps it. What is saved stays for sessions with the full set.`,
      );
    } else if (memory === null) {
      lines.push("Auto memory is off for this session.");
    } else {
      await mkdir(memory.directory, { recursive: true });
      if (!(await exists(memory.indexPath))) await writeFile(memory.indexPath, "", { flag: "wx" });
      const topics = (await readdir(memory.directory).catch(() => [] as string[]))
        .filter((name) => name !== MEMORY_INDEX && !name.startsWith("."))
        .sort();
      lines.push(`Memory for this project: ${show(memory.directory)}`);
      lines.push(
        `  ${MEMORY_INDEX}: the index. Its first ${MEMORY_MAX_LINES} lines load when a session starts${memory.exists ? ` (this one loaded ${memory.loadedLines} of ${memory.totalLines})` : ""}.`,
      );
      for (const topic of topics) lines.push(`  ${topic}`);
    }
    lines.push("", "Instruction files:");
    for (const file of await instructionFiles(ctx)) {
      lines.push(`  ${show(file.path)} (${file.note})`);
    }
    if (offer !== null && offer.pending > 0) {
      lines.push(
        "",
        `Claude Code keeps memory for this project too (${show(offer.from)}). Run \`/memory import\` to see what importing it would copy.`,
      );
    }
    lines.push(
      "",
      "Changes apply from the next session. Files under .claude/ are read, never written, by dawg: edit those in your own editor.",
    );
    return { kind: "output", text: lines.join("\n") };
  },
};
