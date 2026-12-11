/**
 * The editor's file system as a session's file access (round 8): when the editor advertises
 * `fs.readTextFile` or `fs.writeTextFile`, Read, Write, Edit and NotebookEdit read or write text
 * files through `fs/read_text_file` and `fs/write_text_file`, so the model sees the editor's
 * unsaved changes and edits land in the editor; checkpoints read and restore the same way.
 *
 * The engine decides everything before a call gets here: permission rules, protected paths, the
 * working folders, hooks. The editor is only the transport. Here:
 *
 * - Only absolute paths go to the editor, and only of files inside the session's folders (its
 *   working directory and added ones): the editor checks paths against its own roots, so another
 *   file would be refused or asked about twice. Others stay on the disk.
 * - What is not UTF-8 text stays on the disk, so the tools' own checks of other encodings hold
 *   and no byte is re-encoded (review fix): a file that is not valid UTF-8 as a whole, or whose
 *   first bytes hold a NUL (binary, images the tools never send here anyway); PDFs; and Jupyter
 *   notebooks, which an editor may hold as cells rather than as the file's text and whose
 *   outputs can be large. So does a file over `MAX_FILE_CHARS` on the disk (review fix: a ranged
 *   Read of a large log reads the disk, as without an editor).
 * - What comes back is bounded: a reply that is not text, or one over `MAX_FILE_CHARS`, is the
 *   call's error. An error from the editor, a request it does not answer in time, or the
 *   connection ending fails the call with a sentence that says so, never the process.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentContext } from "@agentclientprotocol/sdk/unstable";
import { type FileAccess, FileAccessError } from "@dawg/engine";
import { label } from "./translate.ts";

/** Most characters of a file read through the editor, and most bytes of one on the disk. */
export const MAX_FILE_CHARS = 16 * 1024 * 1024;
/** How long the editor has to answer one read or write (it may ask the person first). */
const FILE_REQUEST_MS = 120_000;
/** Bytes of a file looked at to tell text from what is not. */
const SNIFF_BYTES = 8 * 1024;
/** Kinds of text the editor does not hold as the file's text. */
const LOCAL_EXTENSIONS: ReadonlySet<string> = new Set([".ipynb", ".pdf"]);

export interface EditorFilesDeps {
  acp: AgentContext;
  sessionId: string;
  /** What the editor advertised (`fs.readTextFile`, `fs.writeTextFile`). */
  read: boolean;
  write: boolean;
  /** The session's folders now: its working directory and added directories. */
  roots: () => readonly string[];
  /** For tests: how long a read or write may take. */
  requestMs?: number;
}

/** A request to the editor, given up when `signal` aborts or `ms` pass. */
export async function askEditor(
  acp: AgentContext,
  method: string,
  params: Record<string, unknown>,
  options: { ms: number | null; signal?: AbortSignal | undefined },
): Promise<unknown> {
  // An interrupted call asks nothing.
  options.signal?.throwIfAborted();
  const stop = new AbortController();
  let timedOut = false;
  const timer =
    options.ms === null
      ? null
      : setTimeout(() => {
          timedOut = true;
          stop.abort();
        }, options.ms);
  const onAbort = () => stop.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted === true) onAbort();
  try {
    return await acp.request<unknown>(method, params, {
      cancellationSignal: stop.signal,
      stopWaitingOnCancel: true,
    });
  } catch (error) {
    if (timedOut) throw new EditorTimeout();
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

class EditorTimeout extends Error {
  override name = "EditorTimeout";
  constructor() {
    super("it did not answer in time");
  }
}

/** Why the editor failed, as a short clause: its own message (one line, cut), or a timeout. */
export function editorReason(error: unknown): string {
  if (error instanceof EditorTimeout) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  return label(message === "" ? "no reason given" : message, 300);
}

function inside(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * What the disk has at `file`: UTF-8 text the editor may serve ("text"), nothing ("missing"), or
 * something that stays on the disk ("disk": not a regular file, over `MAX_FILE_CHARS` bytes,
 * binary, or not valid UTF-8 as a whole).
 */
async function onDisk(file: string): Promise<"text" | "missing" | "disk"> {
  const info = await stat(file).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" || error.code === "ENOTDIR" ? null : undefined,
  );
  if (info === null) return "missing";
  if (info === undefined || !info.isFile() || info.size > MAX_FILE_CHARS) return "disk";
  const bytes = await readFile(file).catch(() => null);
  if (bytes === null || bytes.length > MAX_FILE_CHARS) return "disk";
  if (bytes.subarray(0, SNIFF_BYTES).includes(0)) return "disk";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "disk";
  }
  return "text";
}

export function editorFiles(deps: EditorFilesDeps): FileAccess {
  const ms = deps.requestMs ?? FILE_REQUEST_MS;

  /** Whether the editor serves this path at all. */
  const serves = (file: string): boolean =>
    path.isAbsolute(file) &&
    !file.includes("\u0000") &&
    path.resolve(file) === file &&
    !LOCAL_EXTENSIONS.has(path.extname(file).toLowerCase()) &&
    deps.roots().some((root) => inside(file, root));

  const tooLarge = (file: string, size: number) =>
    new FileAccessError(
      `The editor's text of ${file} is too large (${size.toLocaleString("en-US")} characters; the most dawg takes from it is ${MAX_FILE_CHARS.toLocaleString("en-US")}). Read parts of it with a shell command such as sed -n.`,
    );

  return {
    async readText(file, signal) {
      if (!deps.read || !serves(file)) return null;
      // A file only the editor has, or anything but UTF-8 text: the tools read the disk.
      if ((await onDisk(file)) !== "text") return null;
      signal?.throwIfAborted();
      let reply: unknown;
      try {
        reply = await askEditor(
          deps.acp,
          "fs/read_text_file",
          { sessionId: deps.sessionId, path: file },
          { ms, signal },
        );
      } catch (error) {
        signal?.throwIfAborted();
        throw new FileAccessError(`The editor could not read ${file}: ${editorReason(error)}.`);
      }
      const content =
        reply !== null && typeof reply === "object"
          ? (reply as { content?: unknown }).content
          : null;
      if (typeof content !== "string") {
        throw new FileAccessError(`The editor's answer to reading ${file} was not its text.`);
      }
      if (content.length > MAX_FILE_CHARS) throw tooLarge(file, content.length);
      return content;
    },

    async writeText(file, text, signal) {
      if (!deps.write || !serves(file) || text.length > MAX_FILE_CHARS) return false;
      // A new file, or UTF-8 text, goes to the editor; anything else stays on the disk.
      if ((await onDisk(file)) === "disk") return false;
      signal?.throwIfAborted();
      let reply: unknown;
      try {
        reply = await askEditor(
          deps.acp,
          "fs/write_text_file",
          { sessionId: deps.sessionId, path: file, content: text },
          { ms, signal },
        );
      } catch (error) {
        signal?.throwIfAborted();
        throw new FileAccessError(`The editor could not write ${file}: ${editorReason(error)}.`);
      }
      // ACP answers `{}`; anything that is not an object is no answer.
      if (reply === undefined || (reply !== null && typeof reply !== "object")) {
        throw new FileAccessError(`The editor's answer to writing ${file} was malformed.`);
      }
      return true;
    },
  };
}
