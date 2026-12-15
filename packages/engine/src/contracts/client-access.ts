/**
 * Added (Phase 5, round 8): where a session's file tools read and write text files, and where
 * Bash runs a command in the foreground, when that is not this Mac's disk and a child process of
 * dawg's. `dawg acp` sets both for an editor that offers its file system and terminals, so the
 * model sees the editor's unsaved changes, edits land in the editor, and commands show in it.
 *
 * Without one, everything is as it always was. With one, nothing about what is allowed changes:
 * permission rules, protected paths, the working folders, hooks and result limits judge a call
 * before it runs, so the client is only the transport. A session's subagents keep this Mac.
 */

/** A failure the model can act on, from a client that reads or writes files for the session. */
export class FileAccessError extends Error {
  override name = "FileAccessError";
}

/**
 * Text files read and written somewhere other than the disk. Binary files, images and PDFs are
 * never text, so the tools never ask for them.
 */
export interface FileAccess {
  /**
   * The whole text of `path` (absolute), or null when it is read from the disk as usual (a file
   * this access leaves to the disk). Rejects with `FileAccessError` when it fails; a rejection
   * fails the call.
   */
  readText(path: string, signal?: AbortSignal): Promise<string | null>;
  /**
   * Added (Phase 6, milestone 3, review): the whole of `path` as bytes, text or not, or null when
   * it is read from the disk as usual. A dawg's file tools read through its sandbox this way
   * (../dawgs/confined-files.ts). Absent: `readText` alone.
   */
  readBytes?(path: string, signal?: AbortSignal): Promise<Buffer | null>;
  /**
   * Writes `text` as the whole of `path` (absolute), creating it. False when it goes to the disk
   * as usual, true once it was written. Rejects with `FileAccessError` when it fails.
   */
  writeText(path: string, text: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * Added (Phase 6, milestone 3): writes `bytes` as the whole of `path`, text or not, with `mode`
   * when given; false when it goes to the disk as usual. A dawg's file tools write through its
   * sandbox this way (../dawgs/confined-files.ts). Absent: `writeText` alone.
   */
  writeBytes?(
    path: string,
    bytes: Uint8Array,
    mode: number | undefined,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * Added (Phase 6, milestone 3): makes the folder `path` and those above it that are missing;
   * false when the disk does it as usual. Absent: the disk.
   */
  makeDirectory?(path: string, signal?: AbortSignal): Promise<boolean>;
}

/** A foreground command, as dawg would start it. */
export interface TerminalCommand {
  /** The call the command belongs to, for the client to show it in. */
  toolCallId: string;
  /** The program (absolute) and its arguments: the shell, `-c` and the script, wrapper included. */
  file: string;
  args: string[];
  /** Absolute. */
  cwd: string;
  /**
   * The variables dawg sets or changes for the command on top of its own environment (the
   * settings' `env`, the ones that keep commands from waiting on a person). Never the rest.
   */
  env: Record<string, string>;
}

/** How a command run elsewhere ended, with what it printed. */
export interface TerminalExit {
  /** Null when it was ended by a signal, or it never told. */
  code: number | null;
  signal: string | null;
  /** Everything it printed that the client kept, as text. */
  output: string;
  /** Set when the client failed: the command's result is this sentence. */
  error?: string;
}

/** A command started elsewhere. */
export interface TerminalRun {
  /** Resolves once it ended and its output was collected. Never rejects. */
  readonly done: Promise<TerminalExit>;
  /** Stops it (a timeout, an interrupt). Never rejects. */
  kill(): Promise<void>;
}

/** Where Bash runs a foreground command instead of as a child process here. */
export interface CommandTerminal {
  /**
   * Starts `command`. Rejects with a sentence for the model when it could not, or when `signal`
   * (the turn's) aborts first; a command the client starts after that is stopped by it.
   */
  start(command: TerminalCommand, signal?: AbortSignal): Promise<TerminalRun>;
}

/** What `SessionRuntime.setClientAccess` takes: either, or both. */
export interface ClientAccess {
  files?: FileAccess;
  terminal?: CommandTerminal;
}
