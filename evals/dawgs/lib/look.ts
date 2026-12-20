/**
 * What a task's check reads of a run: the data folder the dawgs left (`$WORKSPACE/data`), as the
 * files are. Nothing here is the model's to change: transcripts and reports are dawg-code's, and
 * closed to a dawg's tools.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const workspace = process.env.WORKSPACE ?? process.cwd();
const dawgs = path.join(workspace, "data", "dawgs");

const lines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as T)
    : [];

/** A dawg's folder, by its handle. Fails the check when there is none. */
export function folderOf(handle: string): string {
  for (const id of existsSync(dawgs) ? readdirSync(dawgs) : []) {
    const record = path.join(dawgs, id, "dawg.json");
    if (!id.startsWith("d-") || !existsSync(record)) continue;
    const { handle: its } = JSON.parse(readFileSync(record, "utf8")) as { handle: string };
    if (its === handle) return path.join(dawgs, id);
  }
  return fail(`there is no dawg @${handle}`);
}

/** The text of a file in a dawg's own folder, or null when there is none. */
export function inHome(handle: string, name: string): string | null {
  const file = path.join(folderOf(handle), "home", name);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** What a dawg has noted: the pages of its memory that it wrote itself, as one text. */
export function notesOf(handle: string): string {
  const folder = path.join(folderOf(handle), "memory");
  const names = existsSync(folder) ? readdirSync(folder) : [];
  return names
    .filter((name) => name.endsWith(".md"))
    .map((name) => readFileSync(path.join(folder, name), "utf8"))
    .join("\n");
}

interface Entry {
  type: string;
  message?: {
    content: string | { type: string; text?: string }[];
    kind?: string;
    toolName?: string;
  };
}

export interface Chat {
  /** What the person typed, in order. */
  asked: string[];
  /** The dawg's last words, or "" when it said nothing. */
  answer: string;
  /** The tools whose results came back, in order. */
  used: string[];
  /** Everything that came back from tools. */
  results: string;
}

const textOf = (message: Entry["message"]): string => {
  const content = message?.content ?? "";
  return typeof content === "string" ? content : content.map((part) => part.text ?? "").join("\n");
};

/** A dawg's chats, in the order they were begun. */
export function chatsOf(handle: string): Chat[] {
  const folder = path.join(folderOf(handle), "chats");
  if (!existsSync(folder)) return [];
  // A session's id begins with the time it was made.
  const files = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
  return files.sort().map((name) => {
    const entries = lines<Entry>(path.join(folder, name));
    const results = entries.filter((entry) => entry.type === "tool_result");
    return {
      asked: entries
        .filter((entry) => entry.type === "user" && entry.message?.kind === "prompt")
        .map((entry) => textOf(entry.message)),
      answer: textOf(entries.findLast((entry) => entry.type === "assistant")?.message),
      used: results.map((entry) => entry.message?.toolName ?? ""),
      results: results.map((entry) => textOf(entry.message)).join("\n"),
    };
  });
}

export interface Run {
  cause: string;
  /** The handle of the dawg that handed it over, or null. */
  from: string | null;
  asked: string;
  outcome: string;
  answer: string;
}

/** What a dawg did with nobody watching, or for a teammate, oldest first. */
export function runsOf(handle: string): Run[] {
  interface Line {
    asked: string;
    run: { cause: string; from: { handle?: string } | null };
    report: { outcome: string; answer: string | null };
  }
  return lines<Line>(path.join(folderOf(handle), "activity.jsonl")).map((line) => ({
    cause: line.run.cause,
    from: line.run.from?.handle ?? null,
    asked: line.asked,
    outcome: line.report.outcome,
    answer: line.report.answer ?? "",
  }));
}

/** Work a teammate left in a dawg's inbox without waiting, which no run took. */
export function waitingFor(handle: string): { from: string | null; asked: string }[] {
  const folder = path.join(folderOf(handle), "inbox");
  const names = existsSync(folder) ? readdirSync(folder) : [];
  return names
    .filter((name) => /^\d{15}-r-.*\.json$/.test(name))
    .map((name) => {
      const left = JSON.parse(readFileSync(path.join(folder, name), "utf8")) as {
        message: string;
        run: { from: { handle?: string } | null };
      };
      return { from: left.run.from?.handle ?? null, asked: left.message };
    });
}

export interface GroupTurn {
  handle: string;
  round: number;
  passed: boolean;
  /** What it said in the group chat; "" when it passed. */
  said: string;
}

/** The members' turns in the group chat, in order, as ./group.ts wrote them down. */
export function groupTurns(): GroupTurn[] {
  return lines<GroupTurn>(path.join(workspace, "group.jsonl"));
}

/** Ends the check: the run did not do what the task asks. */
export function fail(why: string): never {
  console.log(`FAIL: ${why}`);
  process.exit(1);
}

/** Goes on only when this holds. */
export function expect(holds: boolean, why: string): asserts holds {
  if (!holds) fail(why);
}

/** The end of a check that found nothing wrong. */
export function pass(): void {
  console.log("PASS");
}
