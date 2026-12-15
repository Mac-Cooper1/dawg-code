/**
 * Added (Phase 5, round 8): a whole file read or written through the session's file access (an
 * ACP editor's buffers, ../../contracts/client-access.ts), or the disk when there is none or it
 * leaves the file to the disk. Without one, these are exactly the calls the tools made before.
 */
import { mkdir, readFile, stat } from "node:fs/promises";
import type { ToolContext } from "../../contracts/tools.ts";
import { type AtomicWriteOptions, atomicWriteFile } from "./atomic-write.ts";

type Where = Pick<ToolContext, "files" | "signal">;

/** The file's bytes: the access's (its bytes, or its text as UTF-8), or the disk's. */
export async function readWholeFile(ctx: Where, filePath: string): Promise<Buffer> {
  return (await readTextThrough(ctx, filePath)) ?? readFile(filePath, { signal: ctx.signal });
}

/**
 * Added (Phase 6, milestone 3, review): a file that is never text (an image): the access's bytes
 * when it gives bytes (a dawg's sandbox), else the disk's. An editor is never asked for it.
 */
export async function readBinaryFile(ctx: Where, filePath: string): Promise<Buffer> {
  return (
    (await ctx.files?.readBytes?.(filePath, ctx.signal)) ??
    readFile(filePath, { signal: ctx.signal })
  );
}

/** The access's bytes or text for a scan, or null to scan the disk. */
export async function readTextThrough(ctx: Where, filePath: string): Promise<Buffer | null> {
  if (ctx.files === undefined) return null;
  // Phase 6, milestone 3 (review): a dawg's sandbox gives the bytes as they are.
  const bytes = (await ctx.files.readBytes?.(filePath, ctx.signal)) ?? null;
  if (bytes !== null) return bytes;
  const text = await ctx.files.readText(filePath, ctx.signal);
  return text === null ? null : Buffer.from(text, "utf8");
}

/**
 * Writes the whole file: through the access when the bytes are UTF-8 text and it takes them,
 * else to the disk in one rename (`atomicWriteFile`). The file's modification time afterwards,
 * 0 when there is none on the disk yet.
 */
export async function writeWholeFile(
  ctx: Where,
  filePath: string,
  bytes: Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<number> {
  // Phase 6, milestone 3: what takes bytes takes them all (a dawg's sandbox).
  if ((await ctx.files?.writeBytes?.(filePath, bytes, options.mode, ctx.signal)) === true) {
    return (await stat(filePath).catch(() => null))?.mtimeMs ?? 0;
  }
  const text = ctx.files === undefined ? null : utf8Text(bytes);
  if (text !== null && (await ctx.files?.writeText(filePath, text, ctx.signal)) === true) {
    return (await stat(filePath).catch(() => null))?.mtimeMs ?? 0;
  }
  await atomicWriteFile(filePath, bytes, options);
  return (await stat(filePath)).mtimeMs;
}

/**
 * Added (Phase 6, milestone 3): makes a missing file's folders: through the session's file access
 * when it does that (a dawg's sandbox), else on the disk.
 */
export async function makeParents(ctx: Where, dir: string): Promise<void> {
  if ((await ctx.files?.makeDirectory?.(dir, ctx.signal)) === true) return;
  await mkdir(dir, { recursive: true });
}

/** The bytes as text, a byte order mark kept as U+FEFF; null when they are not valid UTF-8. */
export function utf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
