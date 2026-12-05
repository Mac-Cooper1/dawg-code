/**
 * Reads a small file the person or a repository supplies (an output style, the keybindings file)
 * without trusting what is at the path: only a regular file, checked before it is opened and
 * again once it is, and at most `maxBytes + 1` bytes off the disk. A FIFO or a device (a
 * repository can link a style to one) can then neither block the reader nor stream into it, and
 * a huge file is refused without being read.
 */
import { constants } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";

export type BoundedRead =
  | { kind: "missing" }
  | { kind: "not-a-file" }
  | { kind: "too-large" }
  | { kind: "unreadable"; code: string | null }
  | { kind: "ok"; buffer: Buffer };

export async function readBoundedFile(path: string, maxBytes: number): Promise<BoundedRead> {
  try {
    // Before opening: opening some devices does something, and a FIFO waits for a writer.
    const info = await stat(path);
    if (!info.isFile()) return { kind: "not-a-file" };
    if (info.size > maxBytes) return { kind: "too-large" };
  } catch (error) {
    return failed(error);
  }
  let handle: FileHandle;
  try {
    // Non-blocking, so a FIFO swapped in since the check is opened at once and refused below.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    return failed(error);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { kind: "not-a-file" };
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    // It grew past the cap since the check.
    if (total > maxBytes) return { kind: "too-large" };
    return { kind: "ok", buffer: buffer.subarray(0, total) };
  } catch (error) {
    return failed(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

function failed(error: unknown): BoundedRead {
  const code = (error as NodeJS.ErrnoException).code ?? null;
  return code === "ENOENT" || code === "ENOTDIR"
    ? { kind: "missing" }
    : { kind: "unreadable", code };
}
