/**
 * The prompt a bare `/loop` runs: the person's `loop.md` when there is one, else dawg's own
 * maintenance prompt (scheduled-tasks page, "Run the built-in maintenance prompt" and "Customize
 * the default prompt with loop.md").
 *
 * The file is read again at every run, so edits apply to the next one. Looked for in the project
 * first, then in the person's home; in each, `.dawg/loop.md` wins over Claude Code's
 * `.claude/loop.md` (only read, never written). Anything past 25,000 bytes is cut off, as
 * documented. Only a regular file is read: a FIFO, a device or a folder of that name is passed
 * over without being opened for reading, so nothing can make a run wait for ever (review).
 */
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";

export const LOOP_FILE_MAX_BYTES = 25_000;

/** dawg's own words for the built-in maintenance prompt. */
export const MAINTENANCE_PROMPT = `Look after this session's work. Go through these in order and stop at the first that has something to do:
1. If the conversation left work unfinished, carry it on.
2. If the current branch has a pull request, tend to it: answer new review comments, fix failing CI runs, and resolve merge conflicts.
3. If nothing is pending, make one small cleanup pass over code changed recently: look for a bug or a needless complication and fix it.
Say in a line or two what you did, or in one line that there was nothing to do.`;

export interface LoopPromptFile {
  /** Absolute path of the file used; null for the built-in prompt. */
  path: string | null;
  text: string;
  /** Whether the file was longer than the limit and was cut. */
  truncated: boolean;
}

/** The files looked at, in order. */
export function loopPromptCandidates(projectDir: string, homeDir: string): string[] {
  return [
    path.join(projectDir, ".dawg", "loop.md"),
    path.join(projectDir, ".claude", "loop.md"),
    path.join(homeDir, ".dawg", "loop.md"),
    path.join(homeDir, ".claude", "loop.md"),
  ];
}

/** Reads the default loop prompt as it is now. */
export async function readLoopPrompt(projectDir: string, homeDir: string): Promise<LoopPromptFile> {
  for (const file of loopPromptCandidates(projectDir, homeDir)) {
    const read = await readCapped(file);
    if (read === null) continue;
    const text = read.text.trim();
    if (text === "") continue;
    return { path: file, text, truncated: read.truncated };
  }
  return { path: null, text: MAINTENANCE_PROMPT, truncated: false };
}

async function readCapped(file: string): Promise<{ text: string; truncated: boolean } | null> {
  // Looked at first, and opened without blocking: a FIFO swapped in between still cannot hang.
  const before = await stat(file).catch(() => null);
  if (before === null || !before.isFile()) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (handle === null) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    // A few bytes past the limit, to see whether the cut falls inside a character.
    const length = Math.min(info.size, LOOP_FILE_MAX_BYTES + 4);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    let end = Math.min(bytesRead, LOOP_FILE_MAX_BYTES);
    if (bytesRead > LOOP_FILE_MAX_BYTES) {
      while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    }
    return {
      text: buffer.subarray(0, end).toString("utf8"),
      truncated: info.size > LOOP_FILE_MAX_BYTES,
    };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
